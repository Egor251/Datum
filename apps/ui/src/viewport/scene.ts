/**
 * Вьюпорт: сцена, камера, управление, загрузка деталей.
 *
 * three.js здесь императивный, без react-three-fiber, и это решение, а не
 * лень. Вьюпорт — долгоживущая поверхность на 60 кадров в секунду,
 * чувствительная к освобождению ресурсов GPU; примирителю между деревом React
 * и циклом отрисовки тут делать нечего.
 *
 * ОТРИСОВКА ПО ТРЕБОВАНИЮ. Кадр запрашивается, только когда что-то изменилось
 * или орбита ещё докатывается: пока человек набирает параметр, приложение не
 * ест процессор вовсе. Раньше цикл кадров крутился всегда и лишь пропускал
 * отрисовку — обещание «не ест вовсе» было неправдой.
 *
 * ЗАМЕНА ДЕТАЛИ — ПО ОТПЕЧАТКУ. Пришло `geom.updated` с тем же отпечатком —
 * не делаем ничего: ни запроса, ни разбора, ни выделения памяти на GPU. Именно
 * ради этого адрес детали и содержит отпечаток её содержимого.
 */
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

import { Caliper, type RayHit } from "./caliper";
import type { Offsets } from "./explode";
import { Mover } from "./mover";
import type { PlacementDTO } from "./placement";
import { buildPlate, type Plate } from "./plate";
import { snap, type Readout, type SnapPoint, type Tool } from "./measure";
import { buildCap, clipPlane, type PlaneName, type SectionFn } from "./section";
import { VIEW_DIRECTIONS, viewUp } from "./orient";

export interface PartGeometry {
  name: string;
  digest: string;
  url: string;
  bbox: number[];
}

/** Образец — импортированная модель, показанная для сравнения, а не деталь. */
export interface GhostGeometry {
  name: string;
  digest: string;
  url: string;
  visible: boolean;
}

export type ViewName = "iso" | "top" | "bottom" | "front" | "back" | "left" | "right";

/** Запрос толщины на сервер: у окна для этого нет канонической геометрии. */
export type ProbeFn = (
  part: string,
  point: [number, number, number],
  direction: [number, number, number],
) => Promise<{ distance: number | null; thickness: number | null }>;

interface Loaded {
  digest: string;
  object: THREE.Object3D;
}

/** Точка замера — и попала ли она на крышку среза, а не на поверхность детали. */
type PickedPoint = SnapPoint & { onCap: boolean };

/** Выделение — цвет акцента окна (`--accent` в styles.css). */
const ACCENT = 0x3d9bff;
/** Замеры — тёплые: на холодной сцене и синем выделении они не теряются. */
const MEASURE = 0xffb547;
/** Образец — стекло цвета акцента: видно, где он, и видно сквозь него детали. */
const GHOST = 0x9ccaff;

/** Слушатель поворота камеры: куб видов и триада осей в углу. */
export type CameraListener = (camera: THREE.Camera) => void;

export class Viewport {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private plate: Plate;
  private parts = new Map<string, Loaded>();
  /**
   * Загрузки в полёте: деталь → отпечаток, который грузится. Раньше деталь
   * попадала в `parts` только в колбэке загрузчика, и второй `sync`, пришедший
   * до конца первой загрузки, грузил её ещё раз: в сцене оставались сироты без
   * освобождения памяти, а при обратном порядке ответов побеждала УСТАРЕВШАЯ
   * версия.
   */
  private pending = new Map<string, string>();
  private partRoot = new THREE.Group();
  /**
   * Образцы — отдельно от деталей: они не ловят замер и выделение, не дают
   * крышек среза, не разъезжаются при разнесении и не бросают тени. Числа
   * снимаются только с деталей — с того, что проверяется и печатается.
   */
  private ghostRoot = new THREE.Group();
  private ghosts = new Map<string, Loaded>();
  /**
   * Проигрыватель симуляции: звенья механизма своими сетками (нулевая поза в
   * координатах сцены), поверх стола. Пока он открыт, детали и образцы
   * спрятаны и не ловят ни выделения, ни замера: на экране — механизм в
   * движении, а не проект (`viewport/sim.ts`).
   */
  private simRoot = new THREE.Group();
  private simLinks: THREE.Object3D[] = [];
  private simToken = 0;
  /** Материалы звеньев и их родные цвета — карта загрузки перекрашивает и возвращает. */
  private simPaint: { material: THREE.MeshStandardMaterial; base: THREE.Color }[][] = [];
  /** Поле МКЭ поверх звена: сетка с цветами вершин, дочерняя у звена (та же рамка). */
  private simStress: { link: number; object: THREE.Object3D } | null = null;
  private simStressToken = 0;
  private ghostPending = new Map<string, string>();
  private outline: THREE.BoxHelper | null = null;
  private selectedName: string | null = null;
  /** Доля полного разнесения, 0 — собрано. */
  private exploded = 0;
  private offsets: Offsets = {};
  /** Звенья не в собранном положении: имя → матрица движения (`joints.ts`). */
  private poses = new Map<string, THREE.Matrix4>();
  private loader = new GLTFLoader();
  private dirty = true;
  private shadowDirty = true;
  private gauge = 0;
  private frame = 0;
  private disposed = false;
  /** Вписывали ли камеру в содержимое хоть раз. */
  private framed = false;
  /**
   * Распорядился ли камерой человек: повернул, приблизил, выбрал вид. До того
   * пришедший образец перевписывает вид вместе с собой — иначе камера,
   * вписанная в кубик, оказывалась внутри большой модели, пришедшей следом.
   * После — вид больше не трогается: выбор человека не перебивают.
   */
  private cameraOwned = false;
  /**
   * Мир для отсечения и пролёта: центр и радиус содержимого вместе со столом.
   * Обновляется с геометрией (`fitShadow`), а не каждый кадр — обход сцены
   * ради габарита на каждом кадре был бы лишним.
   */
  private worldCentre = new THREE.Vector3();
  private worldRadius = 200;
  /** Радиус содержимого (деталей и образцов) — мера шага колеса. */
  private contentRadius = 50;
  private bed: [number, number, number];
  private hidden = new Set<string>();
  private cameraListeners = new Set<CameraListener>();
  private key: THREE.DirectionalLight;
  private environment: THREE.Texture;

  // ------------------------------------------------------------- замеры
  private tool: Tool = "none";
  private picked: PickedPoint[] = [];
  private marks = new THREE.Group();
  private raycaster = new THREE.Raycaster();
  private canvas: HTMLCanvasElement;
  private probeFn: ProbeFn | null = null;
  private onReadout: ((readout: Readout | null) => void) | null = null;
  /** Выбор щелчком: где нажали — щелчок ли это, а не начало поворота. */
  private press: { x: number; y: number; t: number } | null = null;
  private onSelect: ((name: string | null) => void) | null = null;
  /** Штангенциркуль: снап при наведении, размеры с подписями. */
  private caliper: Caliper;
  /** Перемещение и поворот детали мышью — правка положения в проекте. */
  private mover: Mover;
  private placements = new Map<string, PlacementDTO>();
  private placeFn: ((part: string, move: number[], rotate: number[]) => Promise<boolean>) | null = null;

  // ------------------------------------------------------------- сечение
  private sectionFn: SectionFn | null = null;
  private sectionPlane: PlaneName | null = null;
  private sectionAt = 0;
  private caps = new THREE.Group();
  private tunnel = new THREE.Group();
  private flow = new THREE.Group();
  private flowPoints: THREE.Points | null = null;
  private flowVel: Float32Array | null = null;
  private flowBounds: { min: THREE.Vector3; max: THREE.Vector3 } | null = null;
  private flowObstacle: THREE.Box3 | null = null;
  private flowObstacleObj: THREE.Object3D | null = null;
  private flowActive = false;
  private flowVolume: THREE.LineSegments | null = null;
  private flowPuffs: THREE.Points | null = null;
  private flowPuffMat: THREE.ShaderMaterial | null = null;
  private flowStreams: { pts: Float32Array; speed: Float32Array; len: number; step: number; offset: number }[] | null = null;
  private flowPuffOffsets: Float32Array | null = null;
  private flowPuffSizes: Float32Array | null = null;
  private flowPuffCount = 6;
  private flowVolumeStep = 1;
  private flowVolumeTime = 0;
  private flowVolumeTail = 0;
  private flowVolumeDomainLen = 1;
  private flowVolumeColor = new THREE.Color();
  /** Последнее поле: нужен повторный рендер при смене настроек плотности/вида. */
  private lastFlowField: Parameters<Viewport["setFlowVolume"]>[0] = null;
  private flowOpts = { density: 1100, speed: 1, trail: 1, puff: 1, glow: 1 };
  private flowTailBase = 0;
  private flowRebuildTimer = 0;
  private tunnelActive = false;
  /** Испытательная поза трубы для assembly-геометрии (отдельна от placement). */
  private tunnelPose: { part: string; move: number[]; rotate: number[] } | null = null;
  /** Центр сырой (assembly) геометрии детали по её bbox из стора. */
  private rawCentres = new Map<string, THREE.Vector3>();
  private poseCommitFn: ((part: string, move: number[], rotate: number[]) => Promise<boolean>) | null = null;
  private flowFrames: { t: number; points: [number, number, number][] }[] | null = null;
  private flowFrameIndex = 0;
  private flowFrameTime = 0;
  private capTimer = 0;
  private capToken = 0;
  private capBusy = false;
  private capAgain = false;
  private onSectionProblem: ((problem: string | null) => void) | null = null;
  /** Номер замера толщины: поздний ответ прежнего щелчка не ложится поверх. */
  private probeTicket = 0;

  constructor(
    canvas: HTMLCanvasElement,
    token: string,
    bed: [number, number, number] = [256, 256, 256],
  ) {
    this.bed = bed;

    // Ось Z вверх задаётся ГЛОБАЛЬНО, до создания камеры и управления: иначе
    // OrbitControls возьмёт своё умолчание и будет вращать вокруг Y.
    THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

    // Холст ПРОЗРАЧНЫЙ: фон с виньеткой рисует CSS под ним (`.viewport-host`).
    // Градиент в самой сцене стоил бы отдельного прохода на каждый кадр, а
    // на экране неотличим.
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    // Нейтральное тональное отображение: у ACES сдвигаются оттенки, а цвет
    // детали задан проектом и должен остаться тем, что в нём записано.
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.shadowMap.enabled = true;
    // Тень мягкая — дисперсионная (VSM) с размытием. PCF в r186 даёт резкий
    // край, а PCFSoftShadowMap убран. Недостаток VSM — просвечивание на
    // сложных приёмниках — здесь не страшен: тень принимает только пол.
    this.renderer.shadowMap.type = THREE.VSMShadowMap;
    // Карта тени — по требованию (`invalidate`), а не на каждый кадр.
    this.renderer.shadowMap.autoUpdate = false;

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 5000);
    this.camera.up.set(0, 0, 1);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    // Приближение колесом — своё (`onWheel`): у OrbitControls шаг — доля
    // расстояния, и вблизи центра вращения колесо почти переставало двигать.
    this.controls.enableZoom = false;
    this.controls.screenSpacePanning = true;
    this.controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.PAN,
    };
    // Камера тени не меняет — карту перерисовывать незачем (`invalidate`).
    this.controls.addEventListener("change", () => this.invalidate(false));
    this.controls.addEventListener("start", () => {
      this.cameraOwned = true;
    });

    // Токен нужен и загрузчику: /obj/<отпечаток>.glb охраняется наравне с /api.
    // Заголовок не мешает кешу браузера — тот ключуется адресом.
    this.loader.setRequestHeader({ "X-Datum-Token": token });

    this.canvas = canvas;
    // Ручки перемещения — ПЕРВЫМИ: их обработчик нажатия должен отработать
    // раньше нашего, чтобы нажатие по ручке не стало ещё и выбором детали.
    this.mover = new Mover({
      scene: this.scene,
      camera: this.camera,
      canvas,
      orbit: this.controls,
      rayHit: (event) => this.rayHit(event),
      invalidate: () => this.invalidate(),
      commit: (part, move, rotate) =>
        this.placeFn ? this.placeFn(part, move, rotate) : Promise.resolve(false),
    });
    this.caliper = new Caliper({
      scene: this.scene,
      camera: this.camera,
      canvas,
      rayHit: (event) => this.rayHit(event),
      // Наведение штангенциркуля — подсветка и метки, теней они не бросают.
      invalidate: () => this.invalidate(false),
      onReadout: (reading) => this.onReadout?.(reading),
    });
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerCancel);
    canvas.addEventListener("pointerleave", this.onPointerLeave);
    canvas.addEventListener("wheel", this.onWheel, { passive: false });
    canvas.addEventListener("webglcontextlost", this.onContextLost);
    canvas.addEventListener("webglcontextrestored", this.onContextRestored);
    // Прибор памяти: раз в минуту строка в консоль окна (она уходит в
    // window.log). Окно однажды умерло от нехватки памяти после трёх часов
    // работы, и сказать, что росло, было нечем (аудит 2026-11-21).
    this.gauge = window.setInterval(() => console.info(this.memoryLine()), MEMORY_GAUGE_MS);

    // Отсечение — локальное: стол и крышки среза резать не надо.
    this.renderer.localClippingEnabled = true;

    this.plate = buildPlate(bed);
    this.scene.add(this.plate.group, this.partRoot, this.ghostRoot, this.simRoot, this.marks, this.caps, this.tunnel, this.flow);
    // Окружение — процедурная «комната» three: файла в бандле ей не нужно, а
    // блики и мягкие переходы на гранях читаются как объём даже при плоской
    // заливке.
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.scene.environment = this.environment;
    this.scene.environmentIntensity = 0.55;
    this.key = this.addLights();
    this.setView("iso");
    this.invalidate();
  }

  /** Три источника поверх окружения. Возвращает ключевой: он даёт тень. */
  private addLights(): THREE.DirectionalLight {
    this.scene.add(new THREE.HemisphereLight(0xc4d2ea, 0x1a2230, 0.9));
    const key = new THREE.DirectionalLight(0xffffff, 1.9);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.6;
    key.shadow.radius = 10;
    key.shadow.blurSamples = 16;
    // Холодный контровой свет сзади: силуэт отделяется от тёмного фона.
    const rim = new THREE.DirectionalLight(0x8fb8ff, 0.9);
    rim.position.set(220, 300, 160);
    const fill = new THREE.DirectionalLight(0x9fb2d0, 0.35);
    fill.position.set(260, -180, 90);
    this.scene.add(key, key.target, rim, fill);
    this.fitShadow(key);
    return key;
  }

  /**
   * Навести тень на содержимое. Камера тени охватывает габарит деталей с
   * запасом: на весь стол карта в 2048 точек размазала бы тень мелкой детали
   * в пятно.
   */
  private fitShadow(key = this.key): void {
    const box = this.contentBox();
    const centre = box.getCenter(new THREE.Vector3());
    const radius = Math.max(Viewport.radiusOf(box), 20) * 1.6;
    key.target.position.set(centre.x, centre.y, 0);
    key.position.set(centre.x - radius * 0.55, centre.y - radius * 0.8, radius * 1.4);
    const cam = key.shadow.camera;
    cam.left = -radius;
    cam.right = radius;
    cam.top = radius;
    cam.bottom = -radius;
    cam.near = 0.5;
    cam.far = radius * 5;
    cam.updateProjectionMatrix();
    key.target.updateMatrixWorld();
    // Пятно света на полу — там же, где тень: на почти чёрном полу тень
    // не видна, а на освещённом она и держит деталь на столе.
    this.plate.setPool(centre.x, centre.y, radius * 1.25);
    this.worldCentre.copy(centre);
    this.contentRadius = Viewport.radiusOf(box);
    this.worldRadius = Math.max(this.contentRadius, Math.hypot(...this.bed) / 2);
  }

  /**
   * Ближняя и дальняя плоскости — по положению камеры, а не числами навсегда:
   * прежние 0.5…5000 мм обрезали всю сцену при отдалении, а вплотную к мелкой
   * детали ближняя срезала её саму. Отношение дальней к ближней держится в
   * пределах 2·10⁵ — точности буфера глубины на это хватает.
   */
  private fitClipping(): void {
    const cam = this.camera;
    const d = cam.position.distanceTo(this.controls.target);
    const far = cam.position.distanceTo(this.worldCentre) + this.worldRadius * 2;
    const near = Math.max(far / 2e5, Math.min(Math.max(d * 0.01, 0.01), 0.5));
    if (Math.abs(cam.far - far) > far * 0.01 || Math.abs(cam.near - near) > near * 0.01) {
      cam.near = near;
      cam.far = far;
      cam.updateProjectionMatrix();
    }
  }

  /**
   * Приближение колесом — ПОСТОЯННЫМ шагом (просьба владельца). У OrbitControls
   * шаг — доля расстояния до центра вращения: чем ближе, тем больше щелчков на
   * тот же путь, а вплотную колесо почти стоит. Здесь щелчок — всегда одно и
   * то же расстояние: `WHEEL_STEP` радиуса содержимого (деталь в пару
   * сантиметров — миллиметры, стол — сантиметры); с Shift — впятеро мельче.
   *
   * Камера идёт к точке под курсором: она и центр вращения сжимаются к точке
   * курсора на плоскости центра — как `zoomToCursor` у OrbitControls, только
   * на постоянный шаг. Дошли до этой плоскости — пролёт: камера и центр
   * сдвигаются вместе, и колесо ведёт дальше тем же шагом, не упираясь.
   *
   * Единственное исключение — далеко от сцены (дальше полутора исходных
   * видов): там шаг растёт с расстоянием, иначе из «улетевшего» вида
   * пришлось бы крутить сотни щелчков. В рабочем диапазоне скорость одна.
   */
  private onWheel = (event: WheelEvent): void => {
    // С Shift Chromium отдаёт вертикальное колесо как горизонтальное (deltaX).
    const delta = event.deltaY !== 0 ? event.deltaY : event.shiftKey ? event.deltaX : 0;
    if (!this.controls.enabled || delta === 0) return;
    event.preventDefault();
    const cam = this.camera.position;
    const target = this.controls.target;
    const d = cam.distanceTo(target);
    // Мышь даёт ±100…120 на щелчок, тачпад — мелкие порции; построчный режим
    // (deltaMode 1) — в строках.
    const ticks = Math.min(5, Math.abs(delta * (event.deltaMode === 1 ? 33 : 1)) / 100);
    let step = Math.max(this.contentRadius * WHEEL_STEP, 0.05) * ticks * (event.shiftKey ? 0.2 : 1);
    // «Далеко» — дальше полутора исходных видов (и не ближе FAR_RADII радиусов):
    // от вида «как при открытии» и ближе скорость одна.
    const far = Math.max(this.contentRadius * FAR_RADII, this.distanceFor(this.contentRadius) * 1.5);
    if (d > far) step = Math.max(step, d * 0.1 * ticks);
    const closer = delta < 0;

    const rect = this.canvas.getBoundingClientRect();
    this.raycaster.setFromCamera(
      new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1,
                        -((event.clientY - rect.top) / rect.height) * 2 + 1),
      this.camera,
    );
    const ray = this.raycaster.ray.direction;
    const view = target.clone().sub(cam).normalize();
    const cosine = Math.max(ray.dot(view), 1e-3);
    // Точка под курсором на плоскости центра вращения.
    const anchor = cam.clone().addScaledVector(ray, d / cosine);

    if (closer && d - step <= step) {
      // Плоскость центра рядом — пролёт: камера и центр вместе, центр — не
      // ближе двух шагов впереди, чтобы вращение не шло вокруг глаза.
      const shift = ray.clone().multiplyScalar(step);
      cam.add(shift);
      target.copy(cam).addScaledVector(view, Math.max(d, 2 * step));
    } else {
      // Единственный предел отдаления — 500 радиусов сцены: там она уже точка,
      // а без предела камера уходила на 10¹⁰ мм, и точности float не хватало.
      const next = closer ? d - step : Math.min(d + step, this.worldRadius * 500);
      const k = next / d;
      cam.sub(anchor).multiplyScalar(k).add(anchor);
      target.sub(anchor).multiplyScalar(k).add(anchor);
    }
    this.cameraOwned = true;
    this.invalidate();
  };

  /** Камера — туда, где она была при открытии проекта: изометрия на всё содержимое. */
  home(): void {
    this.setView("iso");
  }

  /** Что держит сцена — одной строкой для журнала. */
  memoryLine(): string {
    const info = this.renderer.info;
    const heap = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory
      ?.usedJSHeapSize;
    return `[память] геометрий ${info.memory.geometries}, текстур ${info.memory.textures}, `
      + `программ ${info.programs?.length ?? 0}, деталей ${this.parts.size}, образцов `
      + `${this.ghosts.size}, куча ${heap ? Math.round(heap / 1048576) : "?"} МБ`;
  }

  // Контекст WebGL потерян (драйвер, нехватка видеопамяти): по умолчанию
  // браузер его не возвращает. Разрешаем вернуть, а вернувшийся — перерисовываем:
  // отрисовка по требованию, и сам кадр никто бы не запросил.
  private onContextLost = (event: Event): void => {
    event.preventDefault();
    console.warn("[окно] контекст WebGL потерян — жду возврата");
  };

  private onContextRestored = (): void => {
    console.warn("[окно] контекст WebGL возвращён — перерисовываю");
    this.invalidate();
  };

  /**
   * Нужен кадр. `shadow = false` — когда изменилось только то, что тени не
   * трогает (камера, наведение): карта тени (VSM 2048² с размытием — второй
   * проход всей геометрии) тогда не перерисовывается. Прежде она считалась на
   * КАЖДЫЙ кадр орбиты и наведения, хотя свет и детали стояли. По умолчанию —
   * перерисовать: забытый флаг даёт лишнюю работу, а не застывшую тень.
   */
  invalidate(shadow = true): void {
    this.dirty = true;
    if (shadow) this.shadowDirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.frame || this.disposed) return;
    this.frame = requestAnimationFrame(this.loop);
  }

  /** Откуда и куда смотрит камера — окно сообщает это агенту. */
  view(): { position: number[]; target: number[]; up: number[]; fov: number } {
    const v = (p: THREE.Vector3) => [p.x, p.y, p.z];
    return { position: v(this.camera.position), target: v(this.controls.target), up: v(this.camera.up), fov: this.camera.fov };
  }

  /** Вернуть камеру туда, где она была (`view()`): «Вернуть как было» после показа. */
  restoreView(view: { position: number[]; target: number[]; up: number[] }): void {
    this.camera.position.set(view.position[0], view.position[1], view.position[2]);
    this.camera.up.set(view.up[0], view.up[1], view.up[2]);
    this.controls.target.set(view.target[0], view.target[1], view.target[2]);
    this.controls.update();
    this.invalidate();
  }

  /** Подписаться на движение камеры. Возвращает отписку. */
  onCamera(listener: CameraListener): () => void {
    this.cameraListeners.add(listener);
    listener(this.camera);
    return () => this.cameraListeners.delete(listener);
  }

  /** Показать или спрятать сетку и объём печати. */
  setGrid(visible: boolean): void {
    this.plate.setGrid(visible);
    this.invalidate();
  }

  /** ????????/?????? ????? ????????? (??????? wireframe-???????). */


  setFlowVolume(field: { nx:number; ny:number; nz:number; dx:number; origin:[number,number,number]; u:number[]; v:number[]; w:number[]; solid:number[]; p?:number[] } | null): void {
    this.lastFlowField = field;
    this.disposeFlowVolume();
    this.flowVolumeTime = 0;
    // A real volumetric result replaces the synthetic preview particles.
    if (!(this.flowFrames && this.flowFrames.length) && this.flowPoints) {
      this.flow.remove(this.flowPoints);
      this.flowPoints.geometry.dispose();
      (this.flowPoints.material as THREE.Material).dispose();
      this.flowPoints = null;
      this.flowVel = null;
    }
    if (!field) {
      if (!this.flowPoints && !(this.flowFrames && this.flowFrames.length)) this.flowActive = false;
      this.invalidate();
      return;
    }
    const { nx, ny, nz, dx, origin, u, v, w, solid } = field;
    const at = (i: number, j: number, k: number) => (k * ny + j) * nx + i;
    let maxS = 1e-6;
    for (let s = 0; s < nx * ny * nz; s++) {
      if (solid[s]) continue;
      const sp = Math.hypot(u[s] || 0, v[s] || 0, w[s] || 0);
      if (sp > maxS) maxS = sp;
    }
    // Region of interest: the actual solid voxel footprint, a margin upstream
    // and lateral room to see the flow bend around the shape, plus a long wake
    // downstream. A third of the streamline seeds go here, the rest fill the
    // whole tunnel, so the flow around the model is dense without saturating.
    let sMinI = nx, sMinJ = ny, sMinK = nz, sMaxI = -1, sMaxJ = -1, sMaxK = -1;
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          if (!solid[at(i, j, k)]) continue;
          if (i < sMinI) sMinI = i; if (i > sMaxI) sMaxI = i;
          if (j < sMinJ) sMinJ = j; if (j > sMaxJ) sMaxJ = j;
          if (k < sMinK) sMinK = k; if (k > sMaxK) sMaxK = k;
        }
      }
    }
    const hasSolid = sMaxI >= 0;
    const roiI0 = hasSolid ? Math.max(0, sMinI - Math.max(4, Math.round(nx * 0.03))) : 0;
    const roiI1 = hasSolid ? Math.min(nx - 1, sMaxI + Math.max(8, Math.round(nx * 0.2))) : nx - 1;
    const roiJ0 = hasSolid ? Math.max(0, sMinJ - 5) : 0;
    const roiJ1 = hasSolid ? Math.min(ny - 1, sMaxJ + 5) : ny - 1;
    const roiK0 = hasSolid ? Math.max(0, sMinK - 5) : 0;
    const roiK1 = hasSolid ? Math.min(nz - 1, sMaxK + 5) : nz - 1;
    // Fluid-only trilinear velocity sample in world mm. Solid corners are
    // dropped and the remaining weights renormalised: interpolating with
    // zero-velocity solid cells would collapse the flow a full cell away from
    // the wall, making streamlines stop on an invisible box around the model.
    // The integrator below stops on the real voxel surface instead.
    const sample = (x: number, y: number, z: number): [number, number, number, number] => {
      const fx = (x - origin[0]) / dx - 0.5;
      const fy = (y - origin[1]) / dx - 0.5;
      const fz = (z - origin[2]) / dx - 0.5;
      if (fx < 0 || fy < 0 || fz < 0 || fx > nx - 1 || fy > ny - 1 || fz > nz - 1) return [0, 0, 0, 0];
      const i0 = Math.floor(fx), j0 = Math.floor(fy), k0 = Math.floor(fz);
      const i1 = Math.min(nx - 1, i0 + 1), j1 = Math.min(ny - 1, j0 + 1), k1 = Math.min(nz - 1, k0 + 1);
      const tx = fx - i0, ty = fy - j0, tz = fz - k0;
      const wx0 = 1 - tx, wy0 = 1 - ty, wz0 = 1 - tz;
      let wsum = 0, vx = 0, vy = 0, vz = 0;
      const take = (c: number, wt: number) => {
        if (wt <= 1e-6 || solid[c]) return;
        wsum += wt;
        vx += (u[c] || 0) * wt;
        vy += (v[c] || 0) * wt;
        vz += (w[c] || 0) * wt;
      };
      const c000 = at(i0, j0, k0), c100 = at(i1, j0, k0), c010 = at(i0, j1, k0), c110 = at(i1, j1, k0);
      const c001 = at(i0, j0, k1), c101 = at(i1, j0, k1), c011 = at(i0, j1, k1), c111 = at(i1, j1, k1);
      take(c000, wx0 * wy0 * wz0); take(c100, tx * wy0 * wz0);
      take(c010, wx0 * ty * wz0); take(c110, tx * ty * wz0);
      take(c001, wx0 * wy0 * tz); take(c101, tx * wy0 * tz);
      take(c011, wx0 * ty * tz); take(c111, tx * ty * tz);
      if (wsum < 1e-4) return [0, 0, 0, 0];
      vx /= wsum; vy /= wsum; vz /= wsum;
      return [vx, vy, vz, Math.hypot(vx, vy, vz)];
    };
    const bmin = origin;
    const bmax: [number, number, number] = [origin[0] + nx * dx, origin[1] + ny * dx, origin[2] + nz * dx];
    const ds = dx * 0.8;
    const maxSteps = Math.max(8, Math.ceil((nx * 1.1) / 0.8));
    this.flowTailBase = Math.max(dx * 12, nx * dx * 0.22);
    const tail = this.flowTailBase * this.flowOpts.trail;
    const target = Math.max(60, Math.min(2200, Math.round(this.flowOpts.density)));
    const POFF = 6;
    let seed = 0x9e3779b9;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const streams: { pts: Float32Array; speed: Float32Array; len: number; step: number; offset: number }[] = [];
    const puffOffsets: number[] = [];
    const puffSizes: number[] = [];
    let attempts = 0;
    while (streams.length < target && attempts < target * 8) {
      attempts++;
      // 35% of seeds cover the model + wake ROI, the rest fill the whole tunnel
      // uniformly: short downstream streamlines still fill the wake behind it.
      let sx: number, sy: number, sz: number, ci: number, cj: number, ck: number;
      if (hasSolid && rnd() < 0.35) {
        ci = roiI0 + Math.floor(rnd() * (roiI1 - roiI0 + 1));
        cj = roiJ0 + Math.floor(rnd() * (roiJ1 - roiJ0 + 1));
        ck = roiK0 + Math.floor(rnd() * (roiK1 - roiK0 + 1));
        if (ci >= nx || cj >= ny || ck >= nz || solid[at(ci, cj, ck)]) continue;
        sx = bmin[0] + (ci + 0.1 + rnd() * 0.8) * dx;
        sy = bmin[1] + (cj + 0.1 + rnd() * 0.8) * dx;
        sz = bmin[2] + (ck + 0.1 + rnd() * 0.8) * dx;
      } else {
        sx = bmin[0] + (0.01 + rnd() * 0.98) * (bmax[0] - bmin[0]);
        sy = bmin[1] + (0.04 + rnd() * 0.92) * (bmax[1] - bmin[1]);
        sz = bmin[2] + (0.04 + rnd() * 0.92) * (bmax[2] - bmin[2]);
        ci = Math.floor((sx - origin[0]) / dx); cj = Math.floor((sy - origin[1]) / dx); ck = Math.floor((sz - origin[2]) / dx);
        if (ci < 0 || cj < 0 || ck < 0 || ci >= nx || cj >= ny || ck >= nz || solid[at(ci, cj, ck)]) continue;
      }
      const first = sample(sx, sy, sz);
      if (first[3] < maxS * 0.02) continue;
      const pts: number[] = [];
      const sps: number[] = [];
      let px = sx, py = sy, pz = sz;
      for (let stepIdx = 0; stepIdx < maxSteps; stepIdx++) {
        const smp = sample(px, py, pz);
        const sp = smp[3];
        if (sp < maxS * 0.012) break;
        pts.push(px, py, pz);
        sps.push(Math.min(1, sp / maxS));
        // Advance, halving the step up to the wall so the line ends on the
        // actual model surface rather than a cell away from it.
        let move = ds;
        let moved = false;
        for (let attempt = 0; attempt < 5; attempt++) {
          const qx = px + (smp[0] / sp) * move;
          const qy = py + (smp[1] / sp) * move;
          const qz = pz + (smp[2] / sp) * move;
          const ni = Math.floor((qx - origin[0]) / dx), nj = Math.floor((qy - origin[1]) / dx), nk = Math.floor((qz - origin[2]) / dx);
          if (ni < 0 || nj < 0 || nk < 0 || ni >= nx || nj >= ny || nk >= nz || solid[at(ni, nj, nk)]) {
            move *= 0.5;
            continue;
          }
          px = qx; py = qy; pz = qz;
          moved = true;
          break;
        }
        if (!moved) break;
      }
      if (pts.length < 3 * 3) continue;
      const n = pts.length / 3;
      const len = (n - 1) * ds;
      streams.push({
        pts: new Float32Array(pts),
        speed: new Float32Array(sps),
        len,
        step: ds,
        offset: rnd() * ds * 60,
      });
      const span = len + tail;
      for (let q = 0; q < POFF; q++) {
        puffOffsets.push(rnd() * span);
        puffSizes.push(0.75 + rnd() * 0.7);
      }
    }
    if (!streams.length) { this.invalidate(); return; }
    this.flowStreams = streams;
    this.flowVolumeTail = tail;
    this.flowVolumeDomainLen = nx * dx;
    this.flowVolumeStep = ds;
    this.flowPuffCount = POFF;
    this.flowPuffOffsets = new Float32Array(puffOffsets);
    this.flowPuffSizes = new Float32Array(puffSizes);
    // 1. Thin luminous core lines show exact trajectories and direction.
    const K = 8;
    const verts = streams.length * K * 2;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(verts * 3), 3));
    geom.setAttribute("color", new THREE.BufferAttribute(new Float32Array(verts * 3), 3));
    const mat = new THREE.LineBasicMaterial({
      vertexColors: true, transparent: true, opacity: Math.min(1, 0.38 * this.flowOpts.glow), depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.flowVolume = new THREE.LineSegments(geom, mat);
    this.flowVolume.frustumCulled = false;
    this.flowVolume.renderOrder = 4;
    this.flow.add(this.flowVolume);
    // 2. Soft additive sprites travelling along the same streamlines give the
    // flow real volume (a mist of coloured packets) instead of just 1px lines.
    const nPuff = streams.length * POFF;
    const pgeom = new THREE.BufferGeometry();
    pgeom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(nPuff * 3), 3));
    pgeom.setAttribute("aColor", new THREE.BufferAttribute(new Float32Array(nPuff * 3), 3));
    pgeom.setAttribute("aSize", new THREE.BufferAttribute(new Float32Array(nPuff), 1));
    const pmat = new THREE.ShaderMaterial({
      uniforms: { uProj: { value: 900 } },
      vertexShader: `
        uniform float uProj;
        attribute vec3 aColor;
        attribute float aSize;
        varying vec3 vColor;
        void main() {
          vColor = aColor;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(aSize * (uProj / max(1.0, -mv.z)), 1.5, 72.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        varying vec3 vColor;
        void main() {
          vec2 q = gl_PointCoord - vec2(0.5);
          float r = length(q);
          if (r > 0.5) discard;
          float a = smoothstep(0.5, 0.0, r);
          a *= a;
          gl_FragColor = vec4(vColor, a);
        }`,
      transparent: true, depthWrite: false, depthTest: true,
      blending: THREE.AdditiveBlending,
    });
    this.flowPuffMat = pmat;
    this.flowPuffs = new THREE.Points(pgeom, pmat);
    this.flowPuffs.frustumCulled = false;
    this.flowPuffs.renderOrder = 5;
    this.flow.add(this.flowPuffs);
    this.flowActive = true;
    this.updateFlowVolume();
    this.invalidate();
  }

  private disposeFlowVolume(): void {
    if (this.flowPuffs) {
      this.flow.remove(this.flowPuffs);
      this.flowPuffs.geometry.dispose();
      (this.flowPuffs.material as THREE.Material).dispose();
      this.flowPuffs = null;
    }
    this.flowPuffMat = null;
    if (this.flowVolume) {
      this.flow.remove(this.flowVolume);
      this.flowVolume.geometry.dispose();
      (this.flowVolume.material as THREE.Material).dispose();
      this.flowVolume = null;
    }
    this.flowStreams = null;
    this.flowPuffOffsets = null;
    this.flowPuffSizes = null;
  }

  private updateFlowVolume(): void {
    const streams = this.flowStreams;
    const line = this.flowVolume;
    if (!streams || !line || !streams.length) return;
    const K = 8;
    const POFF = this.flowPuffCount;
    const posAttr = line.geometry.getAttribute("position") as THREE.BufferAttribute;
    const colAttr = line.geometry.getAttribute("color") as THREE.BufferAttribute;
    const pos = posAttr.array as Float32Array;
    const col = colAttr.array as Float32Array;
    const puffs = this.flowPuffs;
    const pmat = this.flowPuffMat;
    const pPos = puffs ? (puffs.geometry.getAttribute("position") as THREE.BufferAttribute) : null;
    const pCol = puffs ? (puffs.geometry.getAttribute("aColor") as THREE.BufferAttribute) : null;
    const pSize = puffs ? (puffs.geometry.getAttribute("aSize") as THREE.BufferAttribute) : null;
    const ppos = pPos ? (pPos.array as Float32Array) : null;
    const pcol = pCol ? (pCol.array as Float32Array) : null;
    const psize = pSize ? (pSize.array as Float32Array) : null;
    if (pmat) {
      // Размер буфера рисования (физические пиксели с учётом pixelRatio),
      // иначе спрайты на HiDPI-экранах были бы вдвое мельче задуманного.
      const h = this.renderer.domElement.height || this.renderer.domElement.clientHeight || 720;
      pmat.uniforms.uProj.value = (h * 0.5) / Math.tan((this.camera.fov * Math.PI) / 360);
    }
    const offs = this.flowPuffOffsets;
    const sizes = this.flowPuffSizes;
    const cellDx = this.flowVolumeStep;
    const tail = this.flowVolumeTail;
    const cycleSpeed = this.flowVolumeDomainLen * 0.28 * this.flowOpts.speed;
    const puffScale = this.flowOpts.puff;
    const glow = this.flowOpts.glow; // traverse the tunnel in ~3.6 s
    const color = this.flowVolumeColor;
    const setColor = (sp: number, alpha: number, arr: Float32Array, idx: number) => {
      const ratio = Math.min(1, Math.max(0, sp));
      // blue (slow) -> cyan -> green -> yellow -> red (fast)
      color.setHSL((1 - ratio) * 0.66, 1.0, 0.56);
      arr[idx] = color.r * alpha; arr[idx + 1] = color.g * alpha; arr[idx + 2] = color.b * alpha;
    };
    const sampleStream = (st: (typeof streams)[number], f: number): [number, number, number, number] => {
      const n = st.pts.length / 3;
      const i0 = Math.min(n - 1, Math.max(0, Math.floor(f)));
      const i1 = Math.min(n - 1, i0 + 1);
      const fx = Math.min(1, Math.max(0, f - i0));
      return [
        st.pts[i0 * 3] + (st.pts[i1 * 3] - st.pts[i0 * 3]) * fx,
        st.pts[i0 * 3 + 1] + (st.pts[i1 * 3 + 1] - st.pts[i0 * 3 + 1]) * fx,
        st.pts[i0 * 3 + 2] + (st.pts[i1 * 3 + 2] - st.pts[i0 * 3 + 2]) * fx,
        st.speed[i0] + (st.speed[i1] - st.speed[i0]) * fx,
      ];
    };
    let vi = 0;
    let pi = 0;
    for (let si = 0; si < streams.length; si++) {
      const st = streams[si];
      const L = st.len;
      const span = L + tail;
      const phase = this.flowVolumeTime * cycleSpeed + st.offset;
      const head = ((phase % span) + span) % span;
      // Streamline segments: a short glowing tail follows the packet head.
      for (let j = 0; j < K; j++) {
        for (let e = 0; e < 2; e++) {
          const uu = (j + e) / K;
          const d = head - tail + uu * tail;
          const dc = Math.min(L, Math.max(0, d));
          const [px, py, pz, sp] = sampleStream(st, dc / st.step);
          const alpha = d >= 0 && d <= L ? 0.10 + 0.55 * Math.sin(Math.PI * uu) : 0;
          pos[vi * 3] = px; pos[vi * 3 + 1] = py; pos[vi * 3 + 2] = pz;
          setColor(sp, alpha, col, vi * 3);
          vi++;
        }
      }
      // Volumetric puffs: each stream carries several soft packets spread
      // along its length, so the whole path shows a translucent moving cloud.
      if (ppos && pcol && psize && offs && sizes) {
        for (let q = 0; q < POFF; q++) {
          const d = (((phase + offs[si * POFF + q]) % span) + span) % span;
          if (d <= 0 || d >= L) {
            ppos[pi * 3] = st.pts[0]; ppos[pi * 3 + 1] = st.pts[1]; ppos[pi * 3 + 2] = st.pts[2];
            pcol[pi * 3] = 0; pcol[pi * 3 + 1] = 0; pcol[pi * 3 + 2] = 0;
            psize[pi] = 0;
            pi++;
            continue;
          }
          const [px, py, pz, sp] = sampleStream(st, d / st.step);
          const env = Math.sin(Math.PI * (d / L));
          const alpha = Math.min(1, (0.045 + 0.11 * Math.pow(Math.max(0, env), 0.8)) * glow);
          ppos[pi * 3] = px; ppos[pi * 3 + 1] = py; ppos[pi * 3 + 2] = pz;
          setColor(sp, alpha, pcol, pi * 3);
          psize[pi] = cellDx * (1.25 + 0.9 * sp) * sizes[si * POFF + q] * (0.6 + 0.4 * env) * puffScale;
          pi++;
        }
      }
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    if (pPos) pPos.needsUpdate = true;
    if (pCol) pCol.needsUpdate = true;
    if (pSize) pSize.needsUpdate = true;
  }

  private stepFlowVolume(dt: number): void {
    this.flowVolumeTime += dt;
    this.updateFlowVolume();
  }

  /**
   * Настройки рендера объёмного потока (плотность, скорость анимации, след,
   * размер сгустков, яркость). Плотность требует перестроения струй — оно
   * дебаунсится; остальное применяется в следующем кадре без пересчёта.
   */
  setFlowOptions(patch: Partial<{ density: number; speed: number; trail: number; puff: number; glow: number }>): void {
    const densityChanged = patch.density !== undefined
      && Math.round(patch.density) !== Math.round(this.flowOpts.density);
    Object.assign(this.flowOpts, patch);
    if (this.flowTailBase > 0) this.flowVolumeTail = this.flowTailBase * this.flowOpts.trail;
    if (this.flowVolume) {
      const m = this.flowVolume.material as THREE.LineBasicMaterial;
      m.opacity = Math.min(1, 0.38 * this.flowOpts.glow);
    }
    if (densityChanged && this.lastFlowField) {
      window.clearTimeout(this.flowRebuildTimer);
      this.flowRebuildTimer = window.setTimeout(() => {
        if (this.lastFlowField) this.setFlowVolume(this.lastFlowField);
      }, 220);
    }
    this.invalidate();
  }

  setFlowParticles(frames: { t: number; points: [number, number, number][] }[] | null): void {
    this.flowFrames = Array.isArray(frames) && frames.length ? frames : null;
    this.flowFrameIndex = 0;
    this.flowFrameTime = 0;
    if (!this.flowFrames) {
      if (this.flowPoints) { this.flow.remove(this.flowPoints); this.flowPoints.geometry.dispose(); (this.flowPoints.material as THREE.Material).dispose(); this.flowPoints = null; }
      this.flowVel = null;
      if (!this.flowVolume && !this.flowPuffs) this.flowActive = false;
      this.invalidate();
      return;
    }
    this.applyFlowFrame(0);
    this.flowActive = true;
    this.invalidate();
  }

  private applyFlowFrame(index: number): void {
    const frames = this.flowFrames;
    if (!frames || !frames.length) return;
    const fr = frames[Math.max(0, Math.min(frames.length - 1, index))];
    const pts = Array.isArray((fr as any).points) ? (fr as any).points : [];
    const count = pts.length;
    if (!this.flowPoints || (this.flowPoints.geometry.getAttribute("position") as THREE.BufferAttribute).count !== count) {
      if (this.flowPoints) {
        this.flow.remove(this.flowPoints);
        this.flowPoints.geometry.dispose();
        (this.flowPoints.material as THREE.Material).dispose();
      }
      const pos = new Float32Array(count * 3);
      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      const mat = new THREE.PointsMaterial({ color: 0x66ccff, size: 2.2, transparent: true, opacity: 0.85, depthWrite: false });
      this.flowPoints = new THREE.Points(geom, mat);
      this.flow.add(this.flowPoints);
    }
    const attr = this.flowPoints.geometry.getAttribute("position") as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    for (let i = 0; i < count; i++) {
      const p = pts[i] || [0,0,0];
      arr[i * 3] = p[0]; arr[i * 3 + 1] = p[1]; arr[i * 3 + 2] = p[2];
    }
    attr.needsUpdate = true;
  }

  /** 3D flow visualization in wind tunnel (visual preview around selected part bbox). */
  setFlowField(cfg: { enabled: boolean; tunnel: { length: number; width: number; height: number; inletMps: number }; obstacle?: THREE.Box3 | null }): void {
    // Реальный результат не должен затираться синтетическим preview, но при
    // выключении режима деактивация обязана пройти (иначе сцена продолжает
    // перерисовываться вхолостую с flowActive=true).
    if (cfg.enabled && ((this.flowFrames && this.flowFrames.length) || this.flowVolume || this.flowPuffs)) {
      this.flowActive = true; // keep real result animating
      this.invalidate();
      return;
    }
    if (this.flowPoints) {
      this.flow.remove(this.flowPoints);
      this.flowPoints.geometry.dispose();
      (this.flowPoints.material as THREE.Material).dispose();
      this.flowPoints = null;
      this.flowVel = null;
    }
    this.flowActive = cfg.enabled;
    this.flowBounds = null;
    let obstacle = cfg.obstacle ?? null;
    let obstacleObj: THREE.Object3D | null = null;
    if (!obstacle && this.selectedName) {
      const loaded = this.parts.get(this.selectedName);
      if (loaded?.object) {
        obstacleObj = loaded.object;
        const box = new THREE.Box3().setFromObject(loaded.object);
        if (!box.isEmpty()) obstacle = box;
      }
    }
    this.flowObstacle = obstacle;
    this.flowObstacleObj = obstacleObj;
    if (!cfg.enabled) { this.invalidate(); return; }

    const L = Math.max(50, Number(cfg?.tunnel?.length ?? 600));
    const W = Math.max(20, Number(cfg?.tunnel?.width ?? 200));
    const H = Math.max(20, Number(cfg?.tunnel?.height ?? 200));
    const cx = this.bed[0] / 2;
    const cy = this.bed[1] / 2;
    const min = new THREE.Vector3(cx - L / 2, cy - W / 2, 0);
    const max = new THREE.Vector3(cx + L / 2, cy + W / 2, H);
    this.flowBounds = { min, max };

    const count = 900;
    const pos = new Float32Array(count * 3);
    const vel = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      pos[i * 3 + 0] = min.x + Math.random() * L;
      pos[i * 3 + 1] = min.y + Math.random() * W;
      pos[i * 3 + 2] = min.z + Math.random() * H;
      vel[i] = 0.5 + Math.random() * 0.8;
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    const mat = new THREE.PointsMaterial({ color: 0x66ccff, size: 1.8, transparent: true, opacity: 0.75, depthWrite: false });
    this.flowPoints = new THREE.Points(geom, mat);
    this.flow.add(this.flowPoints);
    this.flowVel = vel;
    this.invalidate();
  }

  private stepFlow(dt: number): void {
    if ((this.flowVolume || this.flowPuffs) && this.flowStreams) this.stepFlowVolume(dt);
    if (this.flowFrames && this.flowFrames.length && this.flowPoints) {
      this.flowFrameTime += dt;
      const total = this.flowFrames[this.flowFrames.length - 1].t || 1;
      const t = total > 0 ? (this.flowFrameTime % total) : 0;
      let idx = this.flowFrameIndex;
      while (idx + 1 < this.flowFrames.length && this.flowFrames[idx + 1].t <= t) idx++;
      if (t < (this.flowFrames[idx]?.t ?? 0)) idx = 0;
      this.flowFrameIndex = idx;
      this.applyFlowFrame(idx);
      return;
    }
    if (!this.flowActive || !this.flowPoints) return;
    if (!this.flowBounds || !this.flowVel) return;
    const pos = this.flowPoints.geometry.getAttribute("position") as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    const min = this.flowBounds.min, max = this.flowBounds.max;
    const L = max.x - min.x, W = max.y - min.y, H = max.z - min.z;
    const obs = this.flowObstacle;
    const obsObj = this.flowObstacleObj;
    const obsPad = obs ? obs.clone().expandByScalar(6) : null;
    const ray = new THREE.Raycaster();
    const dir = new THREE.Vector3(1, 0, 0);
    for (let i = 0; i < this.flowVel.length; i++) {
      const idxp = i * 3;
      let x = arr[idxp], y = arr[idxp + 1], z = arr[idxp + 2];
      const speed = this.flowVel[i] * Math.max(20, L * 0.15);
      let vx = speed, vy = 0, vz = 0;
      if (obsPad && obs && obsPad.containsPoint(new THREE.Vector3(x, y, z))) {
        const c = obs.getCenter(new THREE.Vector3());
        const size = obs.getSize(new THREE.Vector3());
        const dy = (y - c.y) / Math.max(1, size.y * 0.5);
        const dz = (z - c.z) / Math.max(1, size.z * 0.5);
        const nearSide = Math.abs(dy) > Math.abs(dz);
        if (nearSide) vy += Math.sign(dy || 1) * speed * 1.6;
        else vz += Math.sign(dz || 1) * speed * 1.6;
        vx *= 0.55;
        if (obs.containsPoint(new THREE.Vector3(x, y, z))) {
          if (nearSide) y = c.y + Math.sign(dy || 1) * (size.y * 0.5 + 4);
          else z = c.z + Math.sign(dz || 1) * (size.z * 0.5 + 4);
          x = obs.min.x - 3;
        }
      }
      const nxp = x + vx * dt;
      const nyp = y + vy * dt;
      const nzp = z + vz * dt;
      let blocked = false;
      if (obsObj && obs && obs.clone().expandByScalar(2).containsPoint(new THREE.Vector3(nxp, nyp, nzp))) {
        const origin = new THREE.Vector3(x, y, z);
        const seg = new THREE.Vector3(nxp - x, nyp - y, nzp - z);
        const len = seg.length();
        if (len > 1e-6) {
          dir.copy(seg).multiplyScalar(1 / len);
          ray.set(origin, dir);
          ray.far = len + 1;
          const hits = ray.intersectObject(obsObj, true);
          if (hits.length > 0) blocked = true;
        } else if (obs.containsPoint(new THREE.Vector3(nxp, nyp, nzp))) {
          blocked = true;
        }
      }
      if (blocked && obs) {
        const c = obs.getCenter(new THREE.Vector3());
        const size = obs.getSize(new THREE.Vector3());
        const dy = (y - c.y);
        const dz = (z - c.z);
        if (Math.abs(dy) > Math.abs(dz)) y = c.y + Math.sign(dy || 1) * (size.y * 0.5 + 4);
        else z = c.z + Math.sign(dz || 1) * (size.z * 0.5 + 4);
        x = Math.min(x, obs.min.x - 2);
      } else {
        x = nxp; y = nyp; z = nzp;
      }
      if (x > max.x || y < min.y || y > max.y || z < min.z || z > max.z) {
        x = min.x + Math.random() * (L * 0.05);
        y = min.y + Math.random() * W;
        z = min.z + Math.random() * H;
      }
      arr[idxp] = x; arr[idxp + 1] = y; arr[idxp + 2] = z;
    }
    pos.needsUpdate = true;
  }
  setTunnel(size: { length: number; width: number; height: number; origin?: [number, number, number] } | null): void {
    while (this.tunnel.children.length) {
      const c = this.tunnel.children.pop()!;
      const m = c as THREE.LineSegments;
      m.geometry?.dispose();
      (m.material as THREE.Material | undefined)?.dispose?.();
    }
    // In tunnel mode the blue axis-aligned selection BoxHelper around the model
    // is misleading: it looks like a bounding-box collider for the CFD flow.
    // The selected part is still marked by its emissive glow.
    this.tunnelActive = !!size;
    if (this.outline) this.outline.visible = !this.tunnelActive;
    if (!size) { this.invalidate(); return; }
    const geom = new THREE.BoxGeometry(size.length, size.width, size.height);
    const edges = new THREE.EdgesGeometry(geom);
    geom.dispose();
    const mat = new THREE.LineBasicMaterial({ color: 0x4da3ff, transparent: true, opacity: 0.45 });
    const lines = new THREE.LineSegments(edges, mat);
    // После расчёта origin приходит из поля (угол реальной сетки): рамка точно
    // совпадает с объёмом потока. Иначе — ящик, центрированный на столе.
    if (size.origin) {
      lines.position.set(
        size.origin[0] + size.length / 2,
        size.origin[1] + size.width / 2,
        size.origin[2] + size.height / 2,
      );
    } else {
      // Тот же ящик, что и CFD-домен: центр стола (x,y), стоит на Z=0.
      lines.position.set(this.bed[0] / 2, this.bed[1] / 2, size.height / 2);
    }
    this.tunnel.add(lines);
    this.invalidate();
  }

  /**
   * Спрятать детали. Спрятанная не ловит замер, не даёт крышку среза и не
   * участвует во «вписать» — иначе камера вписывала бы то, чего не видно.
   */
  setHidden(names: string[]): void {
    this.hidden = new Set(names);
    for (const [name, loaded] of this.parts) loaded.object.visible = !this.hidden.has(name);
    if (this.selectedName && this.hidden.has(this.selectedName)) this.select(this.selectedName);
    if (this.sectionPlane) this.scheduleCaps();
    this.fitShadow();
    this.invalidate();
  }

  resize(width: number, height: number): void {
    if (width < 1 || height < 1) return;
    this.renderer.setSize(width, height, false);
    this.caliper.resize(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.invalidate();
  }

  // ------------------------------------------------------------- детали
  /**
   * Свести сцену к присланному набору. Неизменившиеся детали не трогаются.
   *
   * Прежняя версия детали остаётся на экране, пока грузится новая: окно не
   * мигает пустотой на каждой пересборке. Загрузка, которую успели перебить
   * новой версией или удалением детали, по приходу выбрасывается.
   */
  async sync(wanted: PartGeometry[]): Promise<void> {
    const byName = new Map(wanted.map((p) => [p.name, p]));
    // Свежие центры габаритов (в assembly это сырая геометрия скрипта) — опора
    // для испытательной позы трубы.
    for (const p of wanted) {
      if (Array.isArray(p.bbox) && p.bbox.length === 6 && p.bbox.every(Number.isFinite)) {
        this.rawCentres.set(p.name, new THREE.Vector3(
          (p.bbox[0] + p.bbox[3]) / 2,
          (p.bbox[1] + p.bbox[4]) / 2,
          (p.bbox[2] + p.bbox[5]) / 2,
        ));
      }
    }

    for (const [name, loaded] of [...this.parts]) {
      if (!byName.has(name)) {
        this.partRoot.remove(loaded.object);
        disposeTree(loaded.object);
        this.parts.delete(name);
        // Разбор сетки удалённой детали (копии в Float64) штангенциркулю
        // больше не нужен: прежде он жил до следующей загрузки любой детали.
        this.caliper.forget();
      }
    }
    for (const name of [...this.pending.keys()]) {
      if (!byName.has(name)) this.pending.delete(name);    // опоздавшую выбросим
    }

    const jobs = wanted.filter((p) => {
      if (!p.url) return false;
      if (this.parts.get(p.name)?.digest === p.digest) {
        // Уже показана. Если в полёте была другая версия (деталь вернули к
        // прежнему виду) — она устарела: её ответ выбросится по приходу.
        this.pending.delete(p.name);
        return false;
      }
      if (this.pending.get(p.name) === p.digest) return false;  // уже грузится
      this.pending.set(p.name, p.digest);
      return true;
    });
    await Promise.all(jobs.map((p) => this.load(p)));

    // Первая геометрия — единственный момент, когда камеру двигают без
    // просьбы: до неё вписывать было не во что, а после человек уже сам
    // выбрал, куда смотреть, и перебивать его выбор нельзя.
    if (!this.framed && this.parts.size > 0) {
      this.framed = true;
      this.setView("iso");
    }
    if (jobs.length) this.fitShadow();
    // Геометрия сменилась — сменился и срез. Новая деталь без пересчёта
    // крышки выглядела бы полой.
    if (this.sectionPlane && jobs.length) {
      this.section(this.sectionPlane, this.sectionAt);
    }
    this.select(this.selectedName);                // рамка — по новому объекту
    this.invalidate();
  }

  private load(part: PartGeometry): Promise<void> {
    return new Promise((resolve) => {
      this.loader.load(
        part.url,
        (gltf) => {
          const object = gltf.scene;
          // Пока грузилось, деталь могли пересобрать ещё раз или удалить:
          // тогда этот ответ устарел, и показывать его нельзя.
          if (this.disposed || this.pending.get(part.name) !== part.digest) {
            disposeTree(object);
            return resolve();
          }
          this.pending.delete(part.name);
          const previous = this.parts.get(part.name);
          if (previous) {
            this.partRoot.remove(previous.object);
            disposeTree(previous.object);
          }
          object.name = part.name;
          object.visible = !this.hidden.has(part.name);
          object.traverse((node) => {
            if ((node as THREE.Mesh).isMesh) node.castShadow = true;
          });
          // Загрузчик three сам ставит flatShading, когда в файле нет NORMAL, —
          // ровно то, как должна выглядеть деталь CAD.
          this.parts.set(part.name, { digest: part.digest, object });
          // Новая геометрия — прежние черты для штангенциркуля недействительны.
          this.caliper.forget();
          // И показанный замер: прежде линии и число оставались на экране (и
          // уходили агенту как «замер, который видит человек»), а следующий
          // щелчок мерил от точки детали, которой уже нет (найдено обзором).
          if (previous) this.clearMeasurements();
          // Деталь могла пересобраться, пока вид разнесён: без этого она
          // прыгнула бы на место в сборке, а соседи остались бы разведёнными.
          this.placeExploded(part.name, object);
          // И звено, показанное открытым: пересобранная крышка не захлопывается.
          if (this.poses.has(part.name)) this.placePosed(part.name, object);
          this.partRoot.add(object);
          // Пересобранная assembly-геометрия приходит без позы трубы — вернуть её.
          this.applyTunnelPose(part.name, object);
          this.invalidate();
          resolve();
        },
        undefined,
        (error) => {
          if (this.pending.get(part.name) === part.digest) this.pending.delete(part.name);
          console.error(`деталь ${part.name} не загрузилась:`, error);
          resolve();
        },
      );
    });
  }

  // ------------------------------------------------------------ образцы
  /**
   * Свести образцы к присланному набору. Спрятанный образец не грузится
   * вовсе: модель в полтора миллиона треугольников — это десятки мегабайт, и
   * тянуть их ради невидимого незачем.
   */
  syncGhosts(wanted: GhostGeometry[]): void {
    const byName = new Map(wanted.map((g) => [g.name, g]));
    for (const [name, loaded] of [...this.ghosts]) {
      const want = byName.get(name);
      if (!want || want.digest !== loaded.digest) {
        this.ghostRoot.remove(loaded.object);
        disposeTree(loaded.object);
        this.ghosts.delete(name);
      } else {
        loaded.object.visible = want.visible;
      }
    }
    for (const name of [...this.ghostPending.keys()]) {
      const want = byName.get(name);
      if (!want || !want.visible || want.digest !== this.ghostPending.get(name)) {
        this.ghostPending.delete(name);          // опоздавший ответ выбросится
      }
    }
    for (const ghost of wanted) {
      if (!ghost.visible || !ghost.url || this.ghosts.has(ghost.name)) continue;
      if (this.ghostPending.get(ghost.name) === ghost.digest) continue;
      this.ghostPending.set(ghost.name, ghost.digest);
      this.loadGhost(ghost);
    }
    this.invalidate();
  }

  private loadGhost(ghost: GhostGeometry): void {
    this.loader.load(
      ghost.url,
      (gltf) => {
        const object = gltf.scene;
        if (this.disposed || this.ghostPending.get(ghost.name) !== ghost.digest) {
          disposeTree(object);
          return;
        }
        this.ghostPending.delete(ghost.name);
        object.name = ghost.name;
        object.traverse((node) => {
          const mesh = node as THREE.Mesh;
          if (!mesh.isMesh) return;
          for (const material of materialsOf(mesh)) material.dispose();
          mesh.material = new THREE.MeshStandardMaterial({
            color: GHOST,
            emissive: 0x0b2240,
            roughness: 0.45,
            metalness: 0,
            transparent: true,
            opacity: 0.24,
            // Без записи глубины детали внутри образца видны сквозь него.
            depthWrite: false,
          });
          mesh.castShadow = false;
        });
        this.ghosts.set(ghost.name, { digest: ghost.digest, object });
        this.ghostRoot.add(object);
        if (!this.cameraOwned) this.setView("iso");
        this.fitShadow();
        this.invalidate();
      },
      undefined,
      (error) => {
        if (this.ghostPending.get(ghost.name) === ghost.digest) this.ghostPending.delete(ghost.name);
        console.error(`образец ${ghost.name} не загрузился:`, error);
      },
    );
  }

  select(name: string | null): void {
    // Имя запоминается: после замены детали рамку надо построить заново —
    // старая держалась за освобождённый объект и показывала прежний габарит.
    this.selectedName = name;
    if (this.flowActive && this.flowBounds) {
      let obstacle: THREE.Box3 | null = null;
      let obstacleObj: THREE.Object3D | null = null;
      const loaded = name ? this.parts.get(name) : undefined;
      if (loaded?.object) { obstacleObj = loaded.object; const box = new THREE.Box3().setFromObject(loaded.object); if (!box.isEmpty()) obstacle = box; }
      this.flowObstacle = obstacle;
      this.flowObstacleObj = obstacleObj;
    }
    if (this.outline) {
      this.scene.remove(this.outline);
      this.outline.geometry.dispose();
      (this.outline.material as THREE.Material).dispose();
      this.outline = null;
    }
    // Выделенная деталь светится акцентом изнутри — едва, чтобы цвет детали
    // остался её цветом, — и обведена рамкой габарита.
    const glow = new THREE.Color(ACCENT).multiplyScalar(0.16);
    for (const [partName, part] of this.parts) {
      part.object.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (!mesh.isMesh) return;
        for (const material of materialsOf(mesh)) {
          const standard = material as THREE.MeshStandardMaterial;
          if (standard.emissive) standard.emissive.copy(partName === name ? glow : BLACK);
        }
      });
    }
    const loaded = name ? this.parts.get(name) : undefined;
    const tp = name && this.tunnelPose && this.tunnelPose.part === name ? this.tunnelPose : null;
    if (loaded && tp) {
      // В assembly режим Move/Rotate правит испытательную позу трубы, а не
      // печатный placement: синтетический DTO от сырого центра + базовая матрица.
      const centre = this.rawCentres.get(tp.part)
        ?? new THREE.Box3().setFromObject(loaded.object).getCenter(new THREE.Vector3());
      const dto: PlacementDTO = {
        centre: [centre.x, centre.y, centre.z],
        move: [...tp.move],
        rotate: [...tp.rotate],
      };
      const base = this.poseMatrix(centre, tp.move, tp.rotate);
      this.mover.target(name, loaded.object, dto, {
        base,
        commit: (p, m, r) => this.poseCommitFn
          ? this.poseCommitFn(p, m, r)
          : Promise.resolve(false),
      });
    } else {
      this.mover.target(name, loaded?.object ?? null, name ? this.placements.get(name) ?? null : null);
    }
    if (loaded && loaded.object.visible) {
      this.outline = new THREE.BoxHelper(loaded.object, ACCENT);
      const material = this.outline.material as THREE.LineBasicMaterial;
      material.transparent = true;
      material.opacity = 0.75;
      this.outline.visible = !this.tunnelActive;
      this.scene.add(this.outline);
    }
    this.invalidate();
  }

  // --------------------------------------------------------- разнесение
  /**
   * Развести детали по смещениям `offsets`, взятым с долей `fraction`.
   *
   * ЗАМЕРЫ И СРЕЗ ПРИ ЭТОМ ГАСНУТ, и это не лень, а правило проекта: числа на
   * экране обязаны совпадать с числами в проверках. Расстояние между
   * разъехавшимися деталями — не расстояние в конструкции; крышка среза
   * считается сервером по КАНОНИЧЕСКОЙ геометрии и после сдвига оказалась бы
   * не там, где рез. Показать такое значило бы соврать убедительно.
   */
  explode(offsets: Offsets, fraction: number): void {
    this.offsets = offsets;
    const was = this.exploded;
    this.exploded = fraction;
    // Не разнесено и не было: трогать нечего. Смещения пересчитываются на
    // каждую новую геометрию, и прежде это ставило ВСЕ детали в ноль — в том
    // числе только что перенесённую, чья новая версия ещё грузится: она на
    // миг прыгала на старое место.
    if (fraction === 0 && was === 0) return;
    for (const [name, loaded] of this.parts) {
      const o = offsets[name] ?? [0, 0, 0];
      loaded.object.position.set(o[0] * fraction, o[1] * fraction, o[2] * fraction);
    }
    if (fraction > 0 && was === 0) {
      if (this.sectionPlane) this.section(null);
      if (this.tool !== "none") this.setTool("none");
      this.clearMeasurements();
    }
    this.outline?.update();
    this.fitShadow();
    this.invalidate();
  }

  /**
   * Показать звенья шарниров в положениях `poses` (пустое — все на местах).
   *
   * Это вид, как разнесение, и правило то же: замер и срез гаснут — сдвинутое
   * звено не там, где его меряют проверки и режет сервер. Разнесение и ход
   * сменяют друг друга в сторе, поэтому здесь они не складываются.
   */
  poseJoints(poses: Record<string, THREE.Matrix4>): void {
    const before = this.poses;
    this.poses = new Map(Object.entries(poses));
    if (before.size === 0 && this.poses.size === 0) return;
    for (const name of new Set([...before.keys(), ...this.poses.keys()])) {
      const loaded = this.parts.get(name);
      if (loaded) this.placePosed(name, loaded.object);
    }
    if (this.poses.size > 0 && before.size === 0) {
      if (this.sectionPlane) this.section(null);
      if (this.tool !== "none") this.setTool("none");
      this.clearMeasurements();
    }
    this.outline?.update();
    this.fitShadow();
    this.invalidate();
  }

  private placePosed(name: string, object: THREE.Object3D): void {
    const m = this.poses.get(name);
    if (m) {
      m.decompose(object.position, object.quaternion, object.scale);
      return;
    }
    // Звено вернулось. Поворот снимается ВСЕГДА: «Разнести» при открытой
    // крышке сначала разносит (положение), а потом сбрасывает ход — и без
    // этого крышка уехала бы в разнесённый вид повёрнутой.
    object.quaternion.identity();
    object.scale.set(1, 1, 1);
    const o = this.offsets[name] ?? [0, 0, 0];
    object.position.set(o[0] * this.exploded, o[1] * this.exploded, o[2] * this.exploded);
  }

  /** Применить текущее разнесение к только что пришедшей детали. */
  private placeExploded(name: string, object: THREE.Object3D): void {
    const o = this.offsets[name];
    if (!o || this.exploded === 0) return;
    object.position.set(o[0] * this.exploded, o[1] * this.exploded, o[2] * this.exploded);
  }

  // -------------------------------------------------------------- виды
  /**
   * На каком расстоянии объект радиуса `radius` виден целиком.
   *
   * Считать по одному вертикальному углу нельзя: у узкого окна по горизонтали
   * поле зрения МЕНЬШЕ вертикального, и деталь обрезается по бокам — ровно это
   * и случилось, когда справа появилась панель проверок.
   */
  private distanceFor(radius: number): number {
    const fovY = THREE.MathUtils.degToRad(this.camera.fov);
    const fovX = 2 * Math.atan(Math.tan(fovY / 2) * this.camera.aspect);
    const byHeight = radius / Math.sin(fovY / 2);
    const byWidth = radius / Math.sin(fovX / 2);
    return Math.max(byHeight, byWidth) * 1.08; // поля, чтобы не касалось краёв
  }

  private static radiusOf(box: THREE.Box3): number {
    return Math.max(box.getBoundingSphere(new THREE.Sphere()).radius, 5);
  }

  /** Камеру направил человек (клавиша, куб, меню): дальше её не перебивать. */
  ownCamera(): void {
    this.cameraOwned = true;
  }

  setView(view: ViewName): void {
    const box = this.contentBox();
    const centre = box.getCenter(new THREE.Vector3());
    const distance = this.distanceFor(Viewport.radiusOf(box));

    const direction = new THREE.Vector3(...VIEW_DIRECTIONS[view]).normalize();
    this.camera.up.set(...viewUp(view));

    this.camera.position.copy(centre).addScaledVector(direction, distance);
    this.controls.target.copy(centre);
    this.controls.update();
    this.invalidate();
  }

  /** Вписать: всё содержимое, одну деталь или несколько (показ агента). */
  fit(only?: string | string[] | null): void {
    const box = this.contentBox(only ?? undefined);
    const centre = box.getCenter(new THREE.Vector3());
    const distance = this.distanceFor(Viewport.radiusOf(box));
    const direction = this.camera.position
      .clone()
      .sub(this.controls.target)
      .normalize();
    this.camera.position.copy(centre).addScaledVector(direction, distance);
    this.controls.target.copy(centre);
    this.controls.update();
    this.invalidate();
  }

  /** Габарит содержимого; пока деталей нет — стол, чтобы было от чего плясать. */
  private contentBox(only?: string | string[]): THREE.Box3 {
    const box = new THREE.Box3();
    // «Вписать всё» — со всем, что видно, и с образцами тоже: иначе образец
    // рядом с деталью оказывался за краем экрана.
    const names = typeof only === "string" ? [only] : only;
    // Идёт показ симуляции — вписывается механизм: детали спрятаны.
    const source = this.simLinks.length
      ? this.simLinks
      : names && names.length
        ? names.map((name) => this.parts.get(name)?.object)
        : [...this.parts.values(), ...this.ghosts.values()].map((p) => p.object);
    let any = false;
    for (const object of source) {
      if (!object || !object.visible) continue;
      box.expandByObject(object);
      any = true;
    }
    if (!any) {
      box.setFromCenterAndSize(
        new THREE.Vector3(this.bed[0] / 2, this.bed[1] / 2, this.bed[2] / 6),
        new THREE.Vector3(this.bed[0], this.bed[1], this.bed[2] / 3),
      );
    }
    return box;
  }

  // -------------------------------------------------------------- сечение
  setSection(fn: SectionFn, onProblem?: (problem: string | null) => void): void {
    this.sectionFn = fn;
    this.onSectionProblem = onProblem ?? null;
  }

  /**
   * Поставить или убрать секущую плоскость.
   *
   * Отсечение включается сразу — оно мгновенно. Крышка считается на сервере и
   * потому ждёт паузы в движении: иначе каждое движение ползунка порождало бы
   * запрос, и к моменту ответа он уже устарел бы.
   */
  section(plane: PlaneName | null, at = 0): void {
    this.sectionPlane = plane;
    this.sectionAt = at;

    const planes = plane ? [clipPlane(plane, at)] : [];
    this.partRoot.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const material of materialsOf(mesh)) {
        material.clippingPlanes = planes;
        material.clipShadows = true;
        // Отсечённая деталь смотрит на нас изнанкой стенок; без двусторонней
        // отрисовки на месте среза была бы дыра в никуда.
        material.side = plane ? THREE.DoubleSide : THREE.FrontSide;
        material.needsUpdate = true;
      }
    });

    // Любая смена среза делает устаревшими крышки, которые ещё в пути: без
    // этого поздний ответ клал их обратно после выключения среза (или поверх
    // разнесённых деталей) — найдено обзором.
    this.capToken += 1;
    window.clearTimeout(this.capTimer);
    this.clearCaps();
    if (plane) this.scheduleCaps();
    else this.onSectionProblem?.(null);
    this.invalidate();
  }

  private clearCaps(): void {
    for (const child of [...this.caps.children]) {
      this.caps.remove(child);
      const mesh = child as THREE.Mesh;
      mesh.geometry?.dispose();
      for (const material of materialsOf(mesh)) material.dispose();
    }
  }

  private scheduleCaps(): void {
    window.clearTimeout(this.capTimer);
    // 120 мс: меньше — и запросы пойдут очередью во время движения, больше —
    // и пауза становится заметной.
    this.capTimer = window.setTimeout(() => void this.rebuildCaps(), 120);
  }

  private async rebuildCaps(): Promise<void> {
    // Один запрос за раз. Пока он в пути, новые остановки ползунка не шлют
    // своих: запоминается только, что нужен ещё круг, — и он возьмёт уже
    // последнее положение. Так устаревшие срезы не считаются вовсе.
    if (this.capBusy) {
      this.capAgain = true;
      return;
    }
    this.capBusy = true;
    try {
      do {
        this.capAgain = false;
        const plane = this.sectionPlane;
        const fn = this.sectionFn;
        if (!plane || !fn) return;

        // Ответ может прийти после того, как срез сдвинули или выключили:
        // крышка от позиции, которую человек уже проехал, не кладётся.
        const token = this.capToken;
        const at = this.sectionAt;
        const wanted = [...this.parts.entries()].filter(([name]) => !this.hidden.has(name));
        if (!wanted.length) {
          this.clearCaps();
          this.onSectionProblem?.(null);
          continue;
        }
        let answer: Awaited<ReturnType<SectionFn>> | null = null;
        let problem: string | null = null;
        try {
          answer = await fn(wanted.map(([name]) => name), plane, at);
        } catch (e) {
          // Прежде отказ глотался, и срез молча оставался без крышек.
          problem = e instanceof Error ? e.message : String(e);
        }
        if (this.disposed) return;
        if (token !== this.capToken) continue;

        this.clearCaps();
        for (const [name, part] of wanted) {
          const cut = answer?.parts?.[name];
          if (!cut) continue;
          const cap = buildCap(cut, plane, at, colourOf(part.object));
          if (!cap) continue;
          // Чья крышка — для замера: по ней можно ставить точки, контуры
          // посчитаны сервером на канонической геометрии.
          cap.userData.part = name;
          this.caps.add(cap);
        }
        const failed = Object.keys(answer?.failed ?? {});
        if (!problem && failed.length) {
          problem = `срез без крышки у ${failed.join(", ")}: деталь не собралась`;
        }
        this.onSectionProblem?.(problem);
        this.invalidate();
      } while (this.capAgain);
    } finally {
      this.capBusy = false;
    }
  }

  // --------------------------------------------------------------- замеры
  setProbe(fn: ProbeFn, onReadout: (readout: Readout | null) => void): void {
    this.probeFn = fn;
    this.onReadout = onReadout;
  }

  setTool(tool: Tool): void {
    this.tool = tool;
    this.clearMeasurements();
    this.caliper.active = tool === "distance";
    this.mover.setMode(tool === "move" ? "move" : tool === "rotate" ? "rotate" : null);
    // Во время замера орбита мешает: случайный сдвиг мыши превращает клик в
    // поворот, и точка ставится не туда. Левая кнопка отдаётся замеру,
    // панорама и зум остаются. При перемещении орбита остаётся: тянут либо
    // ручку, либо саму деталь, а мимо них — крутят сцену.
    this.controls.enableRotate = tool === "none" || tool === "move" || tool === "rotate";
  }

  /** Положения деталей с сервера: от них считается жест перемещения. */
  setPlacements(placements: Record<string, PlacementDTO>): void {
    this.placements = new Map(Object.entries(placements));
    this.select(this.selectedName);
  }

  /** Как записать положение (операция part_place). */
  setPlaceHandler(fn: (part: string, move: number[], rotate: number[]) => Promise<boolean>): void {
    this.placeFn = fn;
  }

  /** Как сохранить итог жеста как испытательную позу трубы (assembly). */
  setPoseHandler(fn: (part: string, move: number[], rotate: number[]) => Promise<boolean>): void {
    this.poseCommitFn = fn;
  }

  /** Блокировка манипулятора на время серверного CFD-прогона. */
  setTransformLocked(locked: boolean): void {
    this.mover.setLocked(locked);
    this.invalidate();
  }

  /**
   * Испытательная поза трубы поверх сырой assembly-геометрии. null снимает позу
   * и возвращает объект в исходные координаты. Математика та же, что у сервера:
   * x' = R(x−c) + c + move, то есть позиция узла = c + move − R·c, кватернион = R.
   */
  setTunnelPose(part: string | null, pose: { move: number[]; rotate: number[] } | null): void {
    const prevPart = this.tunnelPose?.part ?? null;
    if (!part || !pose) {
      if (prevPart) {
        const old = this.parts.get(prevPart);
        if (old) {
          old.object.position.set(0, 0, 0);
          old.object.quaternion.identity();
          this.placeExploded(prevPart, old.object);
        }
      }
      this.tunnelPose = null;
      if (this.selectedName) this.select(this.selectedName);
      this.invalidate();
      return;
    }
    this.tunnelPose = { part, move: [...pose.move], rotate: [...pose.rotate] };
    const loaded = this.parts.get(part);
    if (loaded) this.applyTunnelPose(part, loaded.object);
    this.select(this.selectedName);
    this.invalidate();
  }

  private poseMatrix(centre: THREE.Vector3, move: number[], rotate: number[]): THREE.Matrix4 {
    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler((rotate[0] || 0) * Math.PI / 180, (rotate[1] || 0) * Math.PI / 180, (rotate[2] || 0) * Math.PI / 180, "ZYX"),
    );
    const rc = centre.clone().applyQuaternion(q);
    const position = new THREE.Vector3(
      centre.x + (move[0] || 0) - rc.x,
      centre.y + (move[1] || 0) - rc.y,
      centre.z + (move[2] || 0) - rc.z,
    );
    return new THREE.Matrix4().compose(position, q, new THREE.Vector3(1, 1, 1));
  }

  private applyTunnelPose(name: string, object: THREE.Object3D): void {
    const tp = this.tunnelPose;
    if (!tp || tp.part !== name) return;
    let centre = this.rawCentres.get(name);
    if (!centre) {
      // На случай раннего вызова до sync: центр объекта в его текущей мировой
      // коробке (объект ещё не тронут позой).
      centre = new THREE.Box3().setFromObject(object).getCenter(new THREE.Vector3());
      this.rawCentres.set(name, centre.clone());
    }
    const m = this.poseMatrix(centre, tp.move, tp.rotate);
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    m.decompose(p, q, s);
    object.position.copy(p);
    object.quaternion.copy(q);
  }

  clearMeasurements(): void {
    this.probeTicket += 1;
    this.caliper?.clear();
    this.picked = [];
    for (const child of [...this.marks.children]) {
      this.marks.remove(child);
      const mesh = child as THREE.Mesh;
      mesh.geometry?.dispose();
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(material)) material.forEach((m) => m.dispose());
      else material?.dispose();
    }
    this.onReadout?.(null);
    this.invalidate();
  }

  /** Выбирать детали щелчком — при инструменте «Обзор». */
  setSelectHandler(fn: (name: string | null) => void): void {
    this.onSelect = fn;
  }

  /** Инструменты, при которых щелчок выбирает деталь. */
  private selecting(): boolean {
    return this.tool === "none" || this.tool === "move" || this.tool === "rotate";
  }

  private onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    // Как в слайсере: схватил любую деталь — её и тащишь. Выделение здесь же,
    // сразу в сцене: ждать круга через React значило бы начать жест без цели.
    if (this.tool === "move" && !this.mover.overHandle) {
      const ray = this.rayHit(event);
      if (ray && ray.part && !ray.onCap && ray.part !== this.selectedName) {
        this.select(ray.part);
        this.onSelect?.(ray.part);
      }
    }
    // Ручка перемещения или хват самой детали — жест, а не щелчок.
    if (this.mover.overHandle || this.mover.pointerDown(event)) {
      this.press = null;
      return;
    }
    if (this.selecting()) {
      this.press = { x: event.clientX, y: event.clientY, t: performance.now() };
      return;
    }
    if (this.tool === "distance") {
      this.caliper.click(event);
      return;
    }
    const hit = this.pick(event);
    if (!hit) return;

    this.addMark(hit.point);
    this.picked.push(hit);

    if (this.tool === "probe") {
      this.picked = [];
      if (hit.onCap) {
        // Зонд меряет ЦЕЛУЮ каноническую деталь: срез на экране — только вид.
        // Толщина «по крышке» была бы про место, которого у детали нет.
        this.onReadout?.({
          tool: "probe",
          text: "по срезу не меряется",
          detail:
            "зонд идёт по целой детали, а срез — только вид. Щёлкните по стенке " +
            "детали или уберите срез",
        });
      } else {
        void this.runProbe(hit);
      }
    }
    this.invalidate();
  };

  /**
   * Щелчок — это нажатие без сдвига. Со сдвигом больше пары пикселей или
   * дольше полусекунды — это был поворот орбиты, и выделение не трогаем.
   */
  private onPointerMove = (event: PointerEvent): void => {
    this.mover.pointerMove(event);
    this.caliper.hover(event);
  };

  private onPointerLeave = (): void => {
    this.caliper.leave();
  };

  private onPointerUp = (event: PointerEvent): void => {
    if (this.mover.pointerUp(event)) return;
    const press = this.press;
    this.press = null;
    if (!press || !this.selecting() || event.button !== 0 || !this.onSelect) return;
    const moved = Math.hypot(event.clientX - press.x, event.clientY - press.y);
    if (moved > 4 || performance.now() - press.t > 500) return;
    const hit = this.pick(event);
    this.onSelect(hit ? hit.part || null : null);
  };

  /** Жест оборван системой: ни переноса, ни щелчка из него не выходит. */
  private onPointerCancel = (event: PointerEvent): void => {
    this.mover.pointerCancel(event);
    this.press = null;
  };

  private async runProbe(hit: SnapPoint): Promise<void> {
    if (!this.probeFn) return;
    // Ответ сервера приходит позже: инструмент могли сменить, замеры сбросить
    // (E, Esc) или щёлкнуть ещё раз — и прежний ответ возвращал на экран
    // «толщину стенки» не к месту и сообщал её агенту (найдено обзором).
    const ticket = ++this.probeTicket;
    this.onReadout?.({ tool: "probe", text: "считаю…", detail: hit.part });
    // Луч пускается СНАРУЖИ внутрь: старт отодвинут по нормали, иначе он
    // упёрся бы в ту самую поверхность, на которой стоит.
    const start = hit.point.clone().addScaledVector(hit.normal, 1.0);
    const direction = hit.normal.clone().negate();
    try {
      const result = await this.probeFn(
        hit.part,
        [start.x, start.y, start.z],
        [direction.x, direction.y, direction.z],
      );
      if (ticket !== this.probeTicket || this.disposed) return;
      const mm = (v: number | null) =>
        v === null ? "—" : `${v.toLocaleString("ru-RU", { maximumFractionDigits: 3 })} мм`;
      this.onReadout?.({
        tool: "probe",
        text: result.thickness === null ? "толщина не найдена" : mm(result.thickness),
        detail:
          `толщина стенки, посчитана на сервере по канонической геометрии\n` +
          `${hit.part} · ${hit.kind} · ` +
          `${hit.point.x.toFixed(2)}, ${hit.point.y.toFixed(2)}, ${hit.point.z.toFixed(2)}`,
      });
    } catch (e) {
      if (ticket !== this.probeTicket || this.disposed) return;
      this.onReadout?.({
        tool: "probe",
        text: "не удалось",
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /**
   * Что под курсором — С УЧЁТОМ СРЕЗА.
   *
   * Луч three о `clippingPlanes` не знает: он попадал в отсечённую, невидимую
   * поверхность, и точка ставилась на верхнюю грань, которой на экране нет, а
   * зонд уходил на сервер с невидимой стороны. Попадания за плоскостью среза
   * отбрасываются, а крышки среза сами становятся целями.
   */
  /**
   * Попадание луча — С УЧЁТОМ СРЕЗА и видимости (см. `pick`), без снапа.
   * Снап решают сами инструменты: штангенциркуль ловит рёбра и окружности.
   */
  private rayHit(event: PointerEvent): RayHit | null {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    this.raycaster.setFromCamera(
      new THREE.Vector2((x / rect.width) * 2 - 1, -(y / rect.height) * 2 + 1),
      this.camera,
    );
    const hits = this.raycaster.intersectObjects(
      [...this.partRoot.children.filter((o) => o.visible && this.partRoot.visible), ...this.caps.children], true);
    const plane = this.sectionPlane ? clipPlane(this.sectionPlane, this.sectionAt) : null;
    const visible = hits.find((h) =>
      this.isCap(h.object) || !plane || plane.distanceToPoint(h.point) >= -1e-6);
    if (!visible) return null;
    const onCap = this.isCap(visible.object);
    const part = onCap ? String(visible.object.userData.part ?? "") : this.partOf(visible.object);
    return { hit: visible, part, onCap };
  }

  private pick(event: PointerEvent): PickedPoint | null {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    this.raycaster.setFromCamera(
      new THREE.Vector2((x / rect.width) * 2 - 1, -(y / rect.height) * 2 + 1),
      this.camera,
    );
    // Луч three о видимости не знает: спрятанная деталь ловила бы клики.
    const hits = this.raycaster.intersectObjects(
      [...this.partRoot.children.filter((o) => o.visible && this.partRoot.visible), ...this.caps.children], true);
    const plane = this.sectionPlane ? clipPlane(this.sectionPlane, this.sectionAt) : null;
    const visible = hits.find((h) =>
      this.isCap(h.object) || !plane || plane.distanceToPoint(h.point) >= -1e-6);
    if (!visible) return null;
    const onCap = this.isCap(visible.object);
    const part = onCap ? String(visible.object.userData.part ?? "") : this.partOf(visible.object);
    return { ...snap(visible, this.camera, rect.width, rect.height, part), onCap };
  }

  private isCap(object: THREE.Object3D): boolean {
    return object.parent === this.caps;
  }

  /** Чей это меш: у загруженного GLB имя стоит на корне сцены детали. */
  private partOf(object: THREE.Object3D): string {
    let node: THREE.Object3D | null = object;
    while (node) {
      if (node.parent === this.partRoot) return node.name;
      node = node.parent;
    }
    return "";
  }

  private addMark(point: THREE.Vector3): void {
    // Размер метки — ЭКРАННЫЙ (см. `loop`): шар в 0.35 мм терялся на детали в
    // 300 мм и закрывал собой деталь в 3 мм.
    const mark = new THREE.Mesh(
      new THREE.SphereGeometry(1, 12, 8),
      new THREE.MeshBasicMaterial({ color: MEASURE, depthTest: false }),
    );
    mark.position.copy(point);
    mark.userData.dot = true;
    mark.renderOrder = 10;           // поверх детали, иначе точка тонет в ней
    this.marks.add(mark);
  }

  // ------------------------------------------------------------- отрисовка
  private loop = (): void => {
    this.frame = 0;
    if (this.disposed) return;
    if (this.flowActive) { this.stepFlow(1 / 60); this.dirty = true; }
    // update() возвращает true, пока орбита докатывается по инерции: тогда
    // нужен следующий кадр. Остальное время кадры не запрашиваются вовсе.
    const moved = this.controls.update();
    if (!moved && !this.dirty) return;
    this.dirty = false;
    this.fitClipping();
    this.outline?.update();
    // Метки замера — постоянного размера на экране, около 6 пикселей.
    const perPixel = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)) /
      Math.max(1, this.canvas.clientHeight);
    for (const mark of this.marks.children) {
      if (!mark.userData.dot) continue;
      mark.scale.setScalar(this.camera.position.distanceTo(mark.position) * perPixel * 3);
    }
    this.renderer.shadowMap.needsUpdate = this.shadowDirty;
    this.shadowDirty = false;
    this.renderer.render(this.scene, this.camera);
    this.caliper.render(this.scene, this.camera, this.canvas.clientHeight);
    for (const listener of this.cameraListeners) listener(this.camera);
    if (moved || this.flowActive) this.schedule();
  };

  // ------------------------------------------------------------ симуляция
  /** Показать механизм: загрузить звенья и спрятать детали. false — не вышло. */
  async showSimulation(links: { name: string; url: string; color: string }[]): Promise<boolean> {
    this.hideSimulation();
    const token = ++this.simToken;
    const loaded = await Promise.all(
      links.map(
        (link) =>
          new Promise<THREE.Object3D | null>((resolve) => {
            this.loader.load(
              link.url,
              (gltf) => resolve(gltf.scene),
              undefined,
              () => resolve(null),
            );
          }),
      ),
    );
    if (this.disposed || token !== this.simToken || loaded.some((o) => o === null)) {
      for (const o of loaded) if (o) disposeTree(o);
      return false;
    }
    this.simLinks = loaded as THREE.Object3D[];
    this.simPaint = [];
    for (const [k, object] of this.simLinks.entries()) {
      object.name = links[k].name;
      const paint: { material: THREE.MeshStandardMaterial; base: THREE.Color }[] = [];
      object.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.castShadow = true;
        // Свой материал у каждого звена: карта перекрашивает его, не трогая общий.
        const own = (materialsOf(mesh)[0] as THREE.MeshStandardMaterial).clone();
        mesh.material = own;
        paint.push({ material: own, base: own.color.clone() });
      });
      this.simPaint.push(paint);
      this.simRoot.add(object);
    }
    this.partRoot.visible = false;
    this.ghostRoot.visible = false;
    this.clearMeasurements();
    this.fitShadow();
    this.invalidate();
    return true;
  }

  /** Поставить звенья: звено → [x, y, z, qw, qx, qy, qz] (мм). */
  setSimulationPoses(poses: number[][]): void {
    for (const [k, object] of this.simLinks.entries()) {
      const p = poses[k];
      if (!p) continue;
      object.position.set(p[0], p[1], p[2]);
      object.quaternion.set(p[4], p[5], p[6], p[3]);
    }
    this.invalidate();
  }

  /** Карта загрузки: звено → доля предела (null — родные цвета). */
  setSimulationLoad(load: number[] | null, color: (u: number) => [number, number, number]): void {
    for (const [k, paint] of this.simPaint.entries()) {
      for (const { material, base } of paint) {
        if (load === null || load[k] === undefined) material.color.copy(base);
        else {
          const [r, g, b] = color(load[k]);
          material.color.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
        }
      }
    }
    this.invalidate();
  }

  /**
   * Поле напряжений МКЭ на звене `link` (номер в записи) — сетка в системе звена
   * при нулевой позе, поэтому она дочерняя у звена и ходит вместе с ним. Родная
   * сетка звена на это время прячется. null — снять. false — не загрузилось.
   */
  async setSimulationStress(link: number | null, url: string | null): Promise<boolean> {
    const token = ++this.simStressToken;
    this.clearSimulationStress();
    if (link === null || url === null) return true;
    const host = this.simLinks[link];
    if (!host) return false;
    const object = await new Promise<THREE.Object3D | null>((resolve) => {
      this.loader.load(url, (gltf) => resolve(gltf.scene), undefined, () => resolve(null));
    });
    if (!object) return false;
    if (this.disposed || token !== this.simStressToken || this.simLinks[link] !== host) {
      disposeTree(object);
      return false;
    }
    object.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      for (const m of materialsOf(mesh)) {
        // Цвета — в вершинах (COLOR_0); основной цвет белый, иначе он умножался бы на карту.
        (m as THREE.MeshStandardMaterial).vertexColors = true;
        m.needsUpdate = true;
      }
    });
    for (const child of host.children) child.visible = false;
    host.add(object);
    this.simStress = { link, object };
    this.invalidate();
    return true;
  }

  private clearSimulationStress(): void {
    const shown = this.simStress;
    if (!shown) return;
    this.simStress = null;
    const host = this.simLinks[shown.link];
    if (host) {
      host.remove(shown.object);
      for (const child of host.children) child.visible = true;
    }
    disposeTree(shown.object);
    this.invalidate();
  }

  hideSimulation(): void {
    this.simToken++;
    this.simStressToken++;
    this.clearSimulationStress();
    for (const paint of this.simPaint) for (const { material } of paint) material.dispose();
    this.simPaint = [];
    for (const object of this.simLinks) {
      this.simRoot.remove(object);
      disposeTree(object);
    }
    this.simLinks = [];
    this.partRoot.visible = true;
    this.ghostRoot.visible = true;
    this.invalidate();
  }

  dispose(): void {
    this.disposed = true;
    this.hideSimulation();
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointercancel", this.onPointerCancel);
    this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
    this.canvas.removeEventListener("wheel", this.onWheel);
    this.canvas.removeEventListener("webglcontextlost", this.onContextLost);
    this.canvas.removeEventListener("webglcontextrestored", this.onContextRestored);
    window.clearInterval(this.gauge);
    this.clearMeasurements();
    this.caliper.dispose();
    this.mover.dispose();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.pending.clear();
    window.clearTimeout(this.capTimer);
    this.clearCaps();
    this.controls.dispose();
    for (const { object } of this.parts.values()) disposeTree(object);
    this.parts.clear();
    for (const { object } of this.ghosts.values()) disposeTree(object);
    this.ghosts.clear();
    this.ghostPending.clear();
    if (this.flowPoints) { this.flowPoints.geometry.dispose(); (this.flowPoints.material as THREE.Material).dispose(); }
    this.disposeFlowVolume();
    this.plate.dispose();
    this.environment.dispose();
    this.cameraListeners.clear();
    this.renderer.dispose();
  }
}

/** Шаг колеса — доля радиуса содержимого на щелчок. */
/** Как часто прибор памяти пишет строку в журнал окна. */
const MEMORY_GAUGE_MS = 60_000;

const WHEEL_STEP = 0.08;
/** Дальше стольких радиусов содержимого шаг колеса растёт с расстоянием. */
const FAR_RADII = 3;

const BLACK = new THREE.Color(0x000000);

function materialsOf(mesh: THREE.Mesh): THREE.Material[] {
  const material = mesh.material;
  return Array.isArray(material) ? material : [material];
}

/** Цвет детали: крышка среза должна быть её оттенка, а не случайной. */
function colourOf(root: THREE.Object3D): THREE.Color {
  let found: THREE.Color | null = null;
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (found || !mesh.isMesh) return;
    const material = materialsOf(mesh)[0] as THREE.MeshStandardMaterial | undefined;
    if (material?.color) found = material.color;
  });
  return (found ?? new THREE.Color(0x9aa0a6)).clone();
}

/** Память GPU не освобождается сама: геометрию и материалы надо снимать руками. */
function disposeTree(root: THREE.Object3D): void {
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    const material = mesh.material;
    if (Array.isArray(material)) material.forEach((m) => m.dispose());
    else material.dispose();
  });
}
