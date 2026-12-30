import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'
import PrinterModel, { type PrinterDimensions, type PrinterStatus } from './printerModel'
import { SmoothPosition, fitView } from './motion'

export interface PrinterPosition {
    X: number
    Y: number
    Z: number
}

export interface PrinterVizOptions {
    /** Pixels on the left covered by an overlay; the printer is centred in the rest. */
    insetLeft?: number
}

const DEFAULT_DIMENSIONS: PrinterDimensions = { X: 220, Y: 220, Z: 250 }
const BACKGROUND = new THREE.Color('#081010')
/** Default 3/4 view: from the front, slightly left (home corner) and above. */
const VIEW_DIRECTION = new THREE.Vector3().setFromSphericalCoords(
    1, THREE.MathUtils.degToRad(66), THREE.MathUtils.degToRad(-32),
)
/** Longest time step in seconds, so a throttled tab doesn't jump on return. */
const MAX_STEP = 0.1

/**
 * Live view of the printer. Owns the renderer, camera and render loop; the
 * machine itself is a `PrinterModel`.
 */
export default class Three3DPrinter {
    public scene: THREE.Scene
    public camera: THREE.PerspectiveCamera
    public renderer: THREE.WebGLRenderer
    private controls: OrbitControls
    private composer: EffectComposer
    private bloomPass: UnrealBloomPass

    private dimensions: PrinterDimensions
    private model: PrinterModel
    private status: PrinterStatus | null = null
    private readonly position = new SmoothPosition()
    private readonly insetLeft: number
    /** Stop re-framing on resize once the user has picked their own angle. */
    private userMovedCamera = false

    private rafId: number | null = null
    private readonly startTime = performance.now()
    private lastFrame = this.startTime
    private isVisible = true
    private onVisibilityChange: () => void

    constructor(
        canvas: HTMLCanvasElement,
        dimensions: PrinterDimensions = DEFAULT_DIMENSIONS,
        options: PrinterVizOptions = {},
    ) {
        this.dimensions = sanitizeDimensions(dimensions)
        this.insetLeft = options.insetLeft ?? 0
        const width = canvas.clientWidth || canvas.width || 800
        const height = canvas.clientHeight || canvas.height || 600

        this.scene = new THREE.Scene()
        this.scene.background = BACKGROUND
        this.scene.add(new THREE.HemisphereLight('#b9f4f7', '#0a1414', 1.6))
        const key = new THREE.DirectionalLight('#dffcff', 1.8)
        key.position.set(-0.6, 1, 0.9)
        this.scene.add(key)

        this.camera = new THREE.PerspectiveCamera(32, width / height, 1, 10000)

        this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false })
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
        this.renderer.setClearColor(BACKGROUND, 1)
        // No tone mapping: colours come out exactly as the UI's tokens, and the
        // background blends into the card around the canvas.
        this.renderer.toneMapping = THREE.NoToneMapping

        this.controls = new OrbitControls(this.camera, this.renderer.domElement)
        this.controls.enableDamping = true
        this.controls.dampingFactor = 0.08
        this.controls.enablePan = false
        this.controls.minPolarAngle = 0.05
        this.controls.maxPolarAngle = Math.PI / 2 - 0.02
        this.controls.addEventListener('start', () => { this.userMovedCamera = true })

        // MSAA × 4 so bloom hits anti-aliased edges, not jaggies; half float
        // because 8-bit linear colour shows bands in the dark background.
        const renderTarget = new THREE.WebGLRenderTarget(width, height, { samples: 4, type: THREE.HalfFloatType })
        this.composer = new EffectComposer(this.renderer, renderTarget)
        this.composer.setPixelRatio(this.renderer.getPixelRatio())
        this.composer.addPass(new RenderPass(this.scene, this.camera))
        this.bloomPass = new UnrealBloomPass(new THREE.Vector2(width / 2, height / 2), 0.45, 0.5, 0.12)
        this.composer.addPass(this.bloomPass)
        this.composer.addPass(new OutputPass())

        this.model = new PrinterModel(this.dimensions)
        this.scene.add(this.model.root)
        this.resize(width, height)

        this.onVisibilityChange = () => {
            this.isVisible = document.visibilityState === 'visible'
        }
        document.addEventListener('visibilitychange', this.onVisibilityChange)

        this.start()
    }

    /**
     * Move the printer to a position in raw printer mm.
     * @param immediate - Jump there instead of animating the travel
     */
    updatePosition(pos: PrinterPosition, immediate = false): void {
        const { X, Y, Z } = this.dimensions
        const x = THREE.MathUtils.clamp(pos.X, 0, X)
        const y = THREE.MathUtils.clamp(pos.Y, 0, Y)
        const z = THREE.MathUtils.clamp(pos.Z, 0, Z)
        if (immediate) {
            this.position.snapTo(x, y, z)
            this.model.setPosition(x, y, z)
        } else {
            this.position.moveTo(x, y, z)
        }
    }

    /** Update temperatures, fan, print state and progress. */
    updateStatus(status: PrinterStatus): void {
        this.status = status
        this.model.setStatus(status)
    }

    /** Resize all three render surfaces (renderer, composer, bloom resolution). */
    resize(width: number, height: number): void {
        if (!width || !height) return
        this.renderer.setSize(width, height, false)
        this.composer.setSize(width, height)
        this.bloomPass.setSize(width / 2, height / 2)
        this.camera.aspect = width / height
        // Shift the picture, not the orbit target, so dragging still rotates
        // around the printer.
        this.camera.setViewOffset(width, height, -this.insetLeft / 2, 0, width, height)
        if (!this.userMovedCamera) this.frameView()
    }

    /** Rebuild the printer if the active profile's dimensions change. */
    setDimensions(dimensions: PrinterDimensions): void {
        const next = sanitizeDimensions(dimensions)
        if (next.X === this.dimensions.X && next.Y === this.dimensions.Y && next.Z === this.dimensions.Z) return
        this.dimensions = next

        this.model.dispose()
        this.model = new PrinterModel(next)
        if (this.status) this.model.setStatus(this.status)
        this.scene.add(this.model.root)

        const { x, y, z } = this.position.current
        this.updatePosition({ X: x, Y: y, Z: z }, true)
        this.userMovedCamera = false
        this.frameView()
    }

    /** Dispose every GPU resource and stop the animation loop. */
    dispose(): void {
        this.stop()
        document.removeEventListener('visibilitychange', this.onVisibilityChange)
        this.controls.dispose()
        this.model.dispose()
        for (const pass of this.composer.passes) pass.dispose()
        this.composer.dispose()
        this.renderer.dispose()
    }

    // ---- internals ------------------------------------------------------

    private start(): void {
        const tick = () => {
            this.rafId = requestAnimationFrame(tick)
            const now = performance.now()
            const dt = Math.min((now - this.lastFrame) / 1000, MAX_STEP)
            this.lastFrame = now
            if (!this.isVisible) return

            this.controls.update()
            if (this.position.step(dt)) {
                const { x, y, z } = this.position.current
                this.model.setPosition(x, y, z)
            }
            this.model.tick(dt, (now - this.startTime) / 1000)
            this.composer.render()
        }
        tick()
    }

    private stop(): void {
        if (this.rafId !== null) cancelAnimationFrame(this.rafId)
        this.rafId = null
    }

    /** Fit the whole machine, including bed travel, into the free area. */
    private frameView(): void {
        const size = this.renderer.getSize(new THREE.Vector2())
        // The inset narrows the free area; keep at least half the canvas.
        const free = Math.max(size.x - this.insetLeft, size.x / 2)
        const { target, distance } = fitView(this.model.framePoints(), VIEW_DIRECTION, this.camera.fov, free / size.y)

        this.controls.minDistance = distance * 0.3
        this.controls.maxDistance = distance * 2.5
        this.controls.target.copy(target)
        this.camera.position.copy(target).addScaledVector(VIEW_DIRECTION, distance)
        this.controls.update()
    }
}

function sanitizeDimensions(d: PrinterDimensions): PrinterDimensions {
    return {
        X: d.X > 0 ? d.X : DEFAULT_DIMENSIONS.X,
        Y: d.Y > 0 ? d.Y : DEFAULT_DIMENSIONS.Y,
        Z: d.Z > 0 ? d.Z : DEFAULT_DIMENSIONS.Z,
    }
}
