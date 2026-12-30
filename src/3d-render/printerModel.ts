import * as THREE from 'three'
import { Line2 } from 'three/examples/jsm/lines/Line2.js'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js'
import type { PrintStatus } from '../types/printer'

export interface PrinterDimensions {
    X: number
    Y: number
    Z: number
}

/** Everything the model displays besides the position. */
export interface PrinterStatus {
    connected: boolean
    /** False while the firmware's position can't be trusted. */
    homed: boolean
    state: PrintStatus['state']
    /** Print progress, 0–100. */
    progress: number
    /** Last reported temperatures in °C. */
    hotend: number
    bed: number
    /** Part-cooling fan, 0–1. */
    fan: number
}

// Same tokens as tailwind.config.ts. X / Y / Z match the coordinate cards.
const CYAN = new THREE.Color('#00dce5')
const ORANGE = new THREE.Color('#fd8b00')
const YELLOW = new THREE.Color('#ffdb40')
const RED = new THREE.Color('#ff3a3a')
const ERROR = new THREE.Color('#ffb4ab')
const HOME = new THREE.Color('#ffb4ab')
const OFF = new THREE.Color('#2e3637')
const PANEL = new THREE.Color('#1c2627')
const PANEL_DARK = new THREE.Color('#121a1a')
const EDGE = new THREE.Color('#4d6163')

const BED_THICKNESS = 4
/** Rim of the bed plate around the printable area. */
const BED_PAD = 4
const HOME_RADIUS = 2.6
const TUBE_POINTS = 28
const FAN_MAX_SPEED = 26 // rad/s
const SPOOL_SPEED = 0.5 // rad/s

/**
 * Bed grid (10 mm minor / 100 mm major lines) with screen-space derivative
 * anti-aliasing. Works in bed-local coordinates so the lines travel with the
 * bed, and brightens around the nozzle to show the spot it is hovering over.
 */
function createGridMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: {
            uColor: { value: CYAN },
            uNozzle: { value: new THREE.Vector2() },
            uSpot: { value: 1 },
            uRadius: { value: 45 },
        },
        vertexShader: /* glsl */ `
            varying vec2 vBed;
            void main() {
                vBed = vec2(position.x, -position.z);
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: /* glsl */ `
            uniform vec3 uColor;
            uniform vec2 uNozzle;
            uniform float uSpot;
            uniform float uRadius;
            varying vec2 vBed;

            float gridLine(vec2 coord, float spacing) {
                vec2 g = abs(fract(coord / spacing - 0.5) - 0.5) / fwidth(coord / spacing);
                return 1.0 - min(min(g.x, g.y), 1.0);
            }

            void main() {
                float lines = max(gridLine(vBed, 10.0) * 0.22, gridLine(vBed, 100.0) * 0.6);
                float d = distance(vBed, uNozzle) / uRadius;
                float spot = exp(-d * d) * uSpot;
                float mask = lines * (0.75 + 1.6 * spot) + spot * 0.10;
                if (mask < 0.001) discard;
                gl_FragColor = vec4(uColor, min(mask, 1.0));
            }
        `,
    })
}

/**
 * A stylised bed-slinger printer sized from the real build volume (1 unit =
 * 1 mm): the bed slides along Y, the gantry climbs along Z and the toolhead
 * runs along X on it.
 *
 * Printer X / Y / Z map to three.js x / −z / y, which keeps the scene
 * right-handed: from the front, X+ is right, Y+ is away from the viewer and Z+
 * is up, like the jog pad and the real machine. The nozzle always sits in the
 * z = 0 plane, so the bed moves towards the viewer as Y grows.
 */
export default class PrinterModel {
    readonly root = new THREE.Group()
    /** Moves along Y. Its origin is the printer's (0, 0, 0) corner. */
    readonly bed = new THREE.Group()
    /** Moves along Z. */
    readonly gantry = new THREE.Group()
    /** Moves along X on the gantry. Its origin is the nozzle tip. */
    readonly toolhead = new THREE.Group()

    private readonly dims: PrinterDimensions
    /** Scale for parts that aren't tied to a dimension (profiles, toolhead). */
    private readonly u: number
    /** Distance from the build volume to the centre of the uprights. */
    private readonly side: number
    private readonly topY: number
    private readonly baseLength: number

    private readonly panelMat = this.solid(PANEL)
    private readonly darkMat = this.solid(PANEL_DARK)
    private readonly bedMat = this.solid(PANEL_DARK)
    private readonly heaterMat = this.solid(PANEL)
    private readonly frameEdge = this.edge(EDGE, 0.85)
    private readonly movingEdge = this.edge(CYAN, 0.6)
    private readonly bedEdge = this.edge(CYAN, 0.95)
    private readonly homeMat = this.glow(HOME, 1)
    private readonly markerMat = this.glow(RED, 0.9)
    private readonly haloMat = this.glow(RED, 0.2)
    private readonly stripMat = this.glow(OFF, 1)
    private readonly gridMat = createGridMaterial()

    private readonly fan = new THREE.Group()
    private readonly spool = new THREE.Group()
    private readonly strip: THREE.Mesh
    private readonly tube: THREE.Line
    private readonly tubeStart = new THREE.Vector3()
    /** Guide lines that spell out the X, Y and Z coordinate, in that order. */
    private readonly guides: Line2[] = []

    private status: PrinterStatus = {
        connected: false, homed: false, state: 'unknown', progress: 0, hotend: 0, bed: 0, fan: 0,
    }
    private hotendHeat = 0
    private bedHeat = 0
    private fanSpeed = 0
    private trust = 0

    constructor(dims: PrinterDimensions) {
        this.dims = dims
        this.u = THREE.MathUtils.clamp(Math.cbrt(dims.X * dims.Y * dims.Z) / 210, 0.4, 2.5)
        this.side = 36 * this.u
        this.topY = dims.Z + 74 * this.u
        this.baseLength = dims.Y * 1.25

        this.haloMat.blending = THREE.AdditiveBlending
        this.haloMat.depthWrite = false

        this.buildFrame()
        this.strip = this.buildStrip()
        this.buildSpool()
        this.buildBed()
        this.buildGantry()
        this.buildToolhead()
        this.tube = this.buildTube()
        this.buildGuides()

        this.gantry.add(this.toolhead)
        this.root.add(this.bed, this.gantry)
        this.setPosition(0, 0, 0)
    }

    /** Pose the machine so the nozzle is at printer coordinates x / y / z. */
    setPosition(x: number, y: number, z: number): void {
        this.bed.position.z = y
        this.gantry.position.y = z
        this.toolhead.position.x = x

        this.setGuide(0, 0, 0.6, -y, x, 0.6, -y)
        this.setGuide(1, x, 0.6, 0, x, 0.6, -y)
        this.setGuide(2, x, 0.6, -y, x, Math.max(z, 0.6), -y)
        ;(this.gridMat.uniforms.uNozzle.value as THREE.Vector2).set(x, y)
        this.updateTube(x, z)
    }

    setStatus(status: PrinterStatus): void {
        this.status = status
    }

    /**
     * Advance everything that isn't position: heat, fan, spool and lights.
     * @param dt - Seconds since the last frame
     * @param time - Seconds since the scene started, drives the pulses
     */
    tick(dt: number, time: number): void {
        const s = this.status
        const printing = s.connected && s.state === 'printing'
        const paused = s.connected && s.state === 'paused'

        // Ease towards the reported values so changes don't pop.
        const hotendHeat = s.connected ? THREE.MathUtils.clamp((s.hotend - 40) / 160, 0, 1) : 0
        const bedHeat = s.connected ? THREE.MathUtils.clamp((s.bed - 30) / 30, 0, 1) : 0
        this.hotendHeat = THREE.MathUtils.damp(this.hotendHeat, hotendHeat, 3, dt)
        this.bedHeat = THREE.MathUtils.damp(this.bedHeat, bedHeat, 3, dt)
        this.fanSpeed = THREE.MathUtils.damp(this.fanSpeed, s.connected ? s.fan : 0, 2, dt)
        this.trust = THREE.MathUtils.damp(this.trust, s.connected && s.homed ? 1 : 0, 5, dt)

        this.heaterMat.emissive.copy(ORANGE)
        this.heaterMat.emissiveIntensity = this.hotendHeat
        this.bedMat.emissive.copy(YELLOW)
        this.bedMat.emissiveIntensity = this.bedHeat * 0.05
        this.bedEdge.color.copy(CYAN).lerp(YELLOW, this.bedHeat)

        this.fan.rotation.z -= this.fanSpeed * FAN_MAX_SPEED * dt
        if (printing) this.spool.rotation.z -= SPOOL_SPEED * dt

        // Nozzle marker and guides fade back while the position is unknown.
        const pulse = 0.5 + 0.5 * Math.sin(time * 3)
        this.markerMat.opacity = 0.25 + this.trust * (0.55 + pulse * 0.2)
        this.haloMat.opacity = 0.05 + this.trust * (0.25 + pulse * 0.12)
        this.homeMat.opacity = 0.55 + 0.45 * Math.sin(time * 2.4)
        this.gridMat.uniforms.uSpot.value = this.trust
        for (const g of this.guides) g.material.opacity = 0.1 + this.trust * 0.8

        // Light bar on the top beam: fills up with the print, otherwise a
        // steady full-width status light.
        const fill = printing || paused ? THREE.MathUtils.clamp(s.progress / 100, 0.02, 1) : 1
        this.strip.scale.x = THREE.MathUtils.damp(this.strip.scale.x, fill, 4, dt)
        this.stripMat.color.copy(this.stripColor())
        this.stripMat.opacity = printing ? 0.75 + 0.25 * pulse : 0.9
    }

    /** Outline of the space the machine can occupy, for framing the camera. */
    framePoints(): THREE.Vector3[] {
        const { X, Y } = this.dims
        const u = this.u
        const x0 = -this.side - 12 * u, x1 = X + this.side + 12 * u
        const points: THREE.Vector3[] = []
        for (const x of [x0, x1]) {
            for (const z of [-this.baseLength / 2, this.baseLength / 2]) points.push(new THREE.Vector3(x, -38 * u, z))
            for (const z of [-52 * u, 0]) points.push(new THREE.Vector3(x, this.topY + 8 * u, z))
        }
        for (const x of [X / 2 - 30 * u, X / 2 + 30 * u]) points.push(new THREE.Vector3(x, this.topY + 66 * u, -40 * u))
        // Bed at both ends of its travel; the home marker can stick out past it.
        const rim = Math.max(BED_PAD, HOME_RADIUS * u)
        for (const x of [-rim, X + rim]) {
            for (const z of [-Y - rim, Y + rim]) points.push(new THREE.Vector3(x, 0, z))
        }
        return points
    }

    dispose(): void {
        this.root.traverse((obj) => {
            const { geometry, material } = obj as unknown as { geometry?: THREE.BufferGeometry, material?: THREE.Material }
            geometry?.dispose()
            material?.dispose()
        })
        this.root.removeFromParent()
    }

    // ---- static structure -----------------------------------------------

    private buildFrame(): void {
        const { X } = this.dims
        const u = this.u
        const left = -this.side, right = X + this.side
        const width = right - left
        const beam = 16 * u
        const baseY = -30 * u
        const backZ = -40 * u
        const uprightH = this.topY - (baseY + beam / 2)
        const add = (w: number, h: number, d: number, x: number, y: number, z: number, mat = this.panelMat) =>
            this.root.add(this.box(w, h, d, mat, this.frameEdge, x, y, z))

        for (const x of [left, right]) {
            add(beam, beam, this.baseLength, x, baseY, 0)
            add(beam, uprightH, beam, x, baseY + beam / 2 + uprightH / 2, backZ)
        }
        for (const z of [-1, 1]) add(width - beam, beam, beam, X / 2, baseY, (z * (this.baseLength - beam)) / 2)
        add(width + beam, beam, beam, X / 2, this.topY + beam / 2, backZ)
        // Rail the bed slides on.
        add(26 * u, 7 * u, this.baseLength - beam * 2, X / 2, -19 * u, 0, this.darkMat)

        // Z motors and lead screws, just inside the uprights.
        for (const x of [left + 15 * u, right - 15 * u]) {
            add(18 * u, 22 * u, 20 * u, x, baseY + 19 * u, backZ, this.darkMat)
            const h = this.topY + 8 * u
            const screw = new THREE.Mesh(new THREE.CylinderGeometry(1.8 * u, 1.8 * u, h, 10), this.panelMat)
            screw.position.set(x, h / 2, backZ)
            this.root.add(screw)
        }
    }

    private buildStrip(): THREE.Mesh {
        const u = this.u
        const width = this.dims.X + this.side * 2 - 8 * u
        // Anchor the bar's left end so scaling x fills it from the left.
        const geom = new THREE.BoxGeometry(width, 3 * u, 1.5 * u).translate(width / 2, 0, 0)
        const strip = new THREE.Mesh(geom, this.stripMat)
        strip.position.set(-this.side + 4 * u, this.topY + 8 * u, -31.5 * u)
        this.root.add(strip)
        return strip
    }

    private buildSpool(): void {
        const u = this.u
        const r = 28 * u
        const disc = (radius: number, depth: number, z: number, mat: THREE.Material, edge: THREE.LineBasicMaterial) => {
            const geom = new THREE.CylinderGeometry(radius, radius, depth, 36).rotateX(Math.PI / 2).translate(0, 0, z)
            this.spool.add(new THREE.Mesh(geom, mat), new THREE.LineSegments(new THREE.EdgesGeometry(geom, 30), edge))
        }
        disc(r, 1.6 * u, -9 * u, this.panelMat, this.frameEdge)
        disc(r * 0.78, 16 * u, 0, this.darkMat, this.movingEdge)
        disc(r * 0.3, 20 * u, 0, this.panelMat, this.frameEdge)

        // Spokes on the front face make the rotation readable.
        const spokes: number[] = []
        for (let i = 0; i < 6; i++) {
            const a = (i / 6) * Math.PI * 2
            for (const k of [0.3, 0.78]) spokes.push(Math.cos(a) * r * k, Math.sin(a) * r * k, 8.4 * u)
        }
        const geom = new THREE.BufferGeometry()
        geom.setAttribute('position', new THREE.Float32BufferAttribute(spokes, 3))
        this.spool.add(new THREE.LineSegments(geom, this.movingEdge))

        this.spool.position.set(this.dims.X / 2, this.topY + 38 * u, -40 * u)
        this.root.add(this.spool)
        this.root.add(this.box(6 * u, 24 * u, 6 * u, this.panelMat, this.frameEdge, this.dims.X / 2, this.topY + 27 * u, -54 * u))
        this.tubeStart.set(this.dims.X / 2 + r * 0.78, this.spool.position.y, -40 * u)
    }

    // ---- moving parts ---------------------------------------------------

    private buildBed(): void {
        const { X, Y } = this.dims
        const u = this.u
        this.bed.add(
            this.box(X + BED_PAD * 2, BED_THICKNESS, Y + BED_PAD * 2, this.bedMat, this.bedEdge, X / 2, -BED_THICKNESS / 2 - 0.4, -Y / 2),
            this.box(X * 0.55, 6 * u, Y * 0.55, this.darkMat, this.frameEdge, X / 2, -BED_THICKNESS - 6 * u, -Y / 2),
        )
        // Levelling knobs.
        for (const x of [X * 0.08, X * 0.92]) {
            for (const y of [Y * 0.08, Y * 0.92]) {
                const knob = new THREE.CylinderGeometry(6 * u, 6 * u, 4 * u, 14).translate(x, -BED_THICKNESS - 7 * u, -y)
                this.bed.add(new THREE.Mesh(knob, this.panelMat), new THREE.LineSegments(new THREE.EdgesGeometry(knob, 30), this.frameEdge))
            }
        }

        const grid = new THREE.PlaneGeometry(X, Y).rotateX(-Math.PI / 2).translate(X / 2, 0, -Y / 2)
        this.gridMat.uniforms.uRadius.value = 45 * u
        this.bed.add(new THREE.Mesh(grid, this.gridMat))

        const home = new THREE.Mesh(new THREE.SphereGeometry(HOME_RADIUS * u, 16, 16), this.homeMat)
        this.bed.add(home)
    }

    private buildGantry(): void {
        const { X } = this.dims
        const u = this.u
        const left = -this.side, right = X + this.side
        this.gantry.add(
            this.box(right - left + 16 * u, 14 * u, 12 * u, this.panelMat, this.movingEdge, X / 2, 34 * u, -24 * u),
            // Brackets riding the uprights, and the X motor on the left one.
            this.box(22 * u, 42 * u, 5 * u, this.darkMat, this.movingEdge, left, 34 * u, -29 * u),
            this.box(22 * u, 42 * u, 5 * u, this.darkMat, this.movingEdge, right, 34 * u, -29 * u),
            this.box(20 * u, 20 * u, 18 * u, this.darkMat, this.frameEdge, left, 34 * u, -9 * u),
        )
    }

    private buildToolhead(): void {
        const u = this.u
        const cylinder = (top: number, bottom: number, h: number, y: number, mat: THREE.Material) => {
            const mesh = new THREE.Mesh(new THREE.CylinderGeometry(top * u, bottom * u, h * u, 20), mat)
            mesh.position.y = y * u
            this.toolhead.add(mesh)
        }
        cylinder(4, 0.7, 6, 3, this.heaterMat)
        cylinder(2, 2, 8, 17, this.panelMat)
        this.toolhead.add(
            this.box(17 * u, 9 * u, 15 * u, this.heaterMat, this.movingEdge, 0, 10.5 * u, 0),
            this.box(38 * u, 42 * u, 4 * u, this.panelMat, this.movingEdge, 0, 34 * u, -14 * u),
            this.box(26 * u, 26 * u, 24 * u, this.darkMat, this.movingEdge, 0, 33 * u, 0),
        )
        cylinder(3, 3, 6, 49, this.panelMat)

        // Fan on the front of the toolhead.
        const ring = new THREE.EdgesGeometry(new THREE.CylinderGeometry(11 * u, 11 * u, 0.1, 28).rotateX(Math.PI / 2), 30)
        const front = new THREE.LineSegments(ring, this.movingEdge)
        front.position.set(0, 33 * u, 12.6 * u)
        this.toolhead.add(front)
        const blade = new THREE.CircleGeometry(9.5 * u, 6, 0, Math.PI / 5)
        const bladeMat = new THREE.MeshBasicMaterial({ color: CYAN, transparent: true, opacity: 0.55, side: THREE.DoubleSide })
        for (let i = 0; i < 5; i++) {
            const mesh = new THREE.Mesh(blade, bladeMat)
            mesh.rotation.z = (i / 5) * Math.PI * 2
            this.fan.add(mesh)
        }
        this.fan.position.copy(front.position)
        this.toolhead.add(this.fan)

        // Glowing nozzle marker: always drawn on top so the exact position
        // stays readable when a part of the machine is in front of it.
        const core = new THREE.Mesh(new THREE.SphereGeometry(2.4 * u, 20, 20), this.markerMat)
        const halo = new THREE.Mesh(new THREE.SphereGeometry(6.5 * u, 20, 20), this.haloMat)
        for (const m of [core, halo]) {
            ;(m.material as THREE.Material).depthTest = false
            m.renderOrder = 10
            this.toolhead.add(m)
        }
    }

    /** Filament tube from the spool to the toolhead. */
    private buildTube(): THREE.Line {
        const geom = new THREE.BufferGeometry()
        geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TUBE_POINTS * 3), 3).setUsage(THREE.DynamicDrawUsage))
        const tube = new THREE.Line(geom, new THREE.LineBasicMaterial({ color: CYAN, transparent: true, opacity: 0.75 }))
        tube.frustumCulled = false
        this.root.add(tube)
        return tube
    }

    /** Re-bend the tube (a cubic bezier) for the current toolhead position. */
    private updateTube(x: number, z: number): void {
        const u = this.u
        const a = this.tubeStart
        const endY = z + 52 * u
        const attr = this.tube.geometry.getAttribute('position') as THREE.BufferAttribute
        for (let i = 0; i < TUBE_POINTS; i++) {
            const t = i / (TUBE_POINTS - 1), k = 1 - t
            const b0 = k * k * k, b1 = 3 * k * k * t, b2 = 3 * k * t * t, b3 = t * t * t
            attr.setXYZ(
                i,
                b0 * a.x + b1 * a.x + b2 * x + b3 * x,
                b0 * a.y + b1 * (a.y - 30 * u) + b2 * (endY + 55 * u) + b3 * endY,
                b0 * a.z + b1 * 25 * u,
            )
        }
        attr.needsUpdate = true
    }

    private buildGuides(): void {
        for (const color of [CYAN, ORANGE, YELLOW]) {
            const mat = new LineMaterial({ color: color.getHex(), linewidth: 2.5, transparent: true })
            const line = new Line2(new LineGeometry().setPositions([0, 0, 0, 0, 0, 0]), mat)
            line.frustumCulled = false
            this.bed.add(line)
            this.guides.push(line)
        }
    }

    /** Write straight into the line's buffer; `setPositions` would allocate. */
    private setGuide(idx: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number): void {
        const data = (this.guides[idx].geometry.getAttribute('instanceStart') as THREE.InterleavedBufferAttribute).data
        ;(data.array as Float32Array).set([ax, ay, az, bx, by, bz])
        data.needsUpdate = true
    }

    private stripColor(): THREE.Color {
        const s = this.status
        if (!s.connected) return OFF
        switch (s.state) {
            case 'paused': return YELLOW
            case 'error':
            case 'stopped': return ERROR
            case 'printing': return CYAN
            default: return s.homed ? CYAN : ORANGE
        }
    }

    // ---- part helpers ---------------------------------------------------

    /** A shaded box with glowing outlines — the look every part shares. */
    private box(
        w: number, h: number, d: number,
        fill: THREE.Material, edge: THREE.LineBasicMaterial,
        x: number, y: number, z: number,
    ): THREE.Group {
        const geom = new THREE.BoxGeometry(w, h, d)
        const group = new THREE.Group()
        group.add(new THREE.Mesh(geom, fill), new THREE.LineSegments(new THREE.EdgesGeometry(geom), edge))
        group.position.set(x, y, z)
        return group
    }

    private solid(color: THREE.Color): THREE.MeshStandardMaterial {
        // Pushed back slightly in depth so the outlines on its edges stay crisp.
        return new THREE.MeshStandardMaterial({
            color, roughness: 0.7, metalness: 0.2,
            polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
        })
    }

    private edge(color: THREE.Color, opacity: number): THREE.LineBasicMaterial {
        return new THREE.LineBasicMaterial({ color, transparent: true, opacity })
    }

    private glow(color: THREE.Color, opacity: number): THREE.MeshBasicMaterial {
        return new THREE.MeshBasicMaterial({ color, transparent: true, opacity })
    }
}
