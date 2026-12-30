import * as THREE from 'three'

/**
 * Critically damped follow of a moving target. The firmware only reports where
 * a move *ends*, so this fills in the travel between two reports: it starts and
 * stops smoothly, never overshoots, and can be retargeted mid-move without a
 * jump in speed. Damping acts on the whole vector (not per axis), so a move
 * that starts from rest travels in a straight line like the real toolhead.
 */
export class SmoothPosition {
    readonly current = new THREE.Vector3()
    private readonly target = new THREE.Vector3()
    private readonly velocity = new THREE.Vector3()
    private readonly smoothTime: number
    private readonly maxSpeed: number

    // Scratch vectors so stepping every frame stays allocation-free.
    private readonly change = new THREE.Vector3()
    private readonly goal = new THREE.Vector3()
    private readonly temp = new THREE.Vector3()

    /**
     * @param smoothTime - Rough time in seconds to close a short distance
     * @param maxSpeed - Speed cap in mm/s for long moves
     */
    constructor(smoothTime = 0.22, maxSpeed = 260) {
        this.smoothTime = smoothTime
        this.maxSpeed = maxSpeed
    }

    moveTo(x: number, y: number, z: number): void {
        this.target.set(x, y, z)
    }

    /** Go straight to a position without animating. */
    snapTo(x: number, y: number, z: number): void {
        this.target.set(x, y, z)
        this.current.copy(this.target)
        this.velocity.set(0, 0, 0)
    }

    /** Advance by `dt` seconds. Returns false once the target is reached. */
    step(dt: number): boolean {
        if (this.current.equals(this.target)) return false
        if (dt <= 0) return true

        const omega = 2 / this.smoothTime
        const x = omega * dt
        const decay = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x)

        this.change.subVectors(this.current, this.target).clampLength(0, this.maxSpeed * this.smoothTime)
        this.goal.subVectors(this.current, this.change)
        this.temp.copy(this.velocity).addScaledVector(this.change, omega).multiplyScalar(dt)
        this.velocity.addScaledVector(this.temp, -omega).multiplyScalar(decay)
        this.current.copy(this.goal).addScaledVector(this.change.add(this.temp), decay)

        if (this.current.distanceTo(this.target) < 0.01) {
            this.snapTo(this.target.x, this.target.y, this.target.z)
        }
        return true
    }
}

/**
 * Orbit target and distance that fit `points` into the camera's view, looking
 * along `direction` (from the target towards the camera).
 *
 * @param fov - Vertical field of view in degrees
 * @param aspect - Width / height of the area to fill
 * @param margin - Share of the view left empty around the points
 */
export function fitView(
    points: THREE.Vector3[],
    direction: THREE.Vector3,
    fov: number,
    aspect: number,
    margin = 0.06,
): { target: THREE.Vector3; distance: number } {
    const back = direction.clone().normalize()
    const right = new THREE.Vector3(0, 1, 0).cross(back).normalize()
    const up = back.clone().cross(right)
    const tanV = Math.tan(THREE.MathUtils.degToRad(fov / 2)) * (1 - margin)
    const tanH = tanV * aspect

    const target = new THREE.Box3().setFromPoints(points).getCenter(new THREE.Vector3())
    const rel = new THREE.Vector3()
    let distance = 0

    // Perspective makes the near side larger, so the box centre isn't the
    // picture centre. Re-centre on the projected bounds a few times.
    for (let i = 0; i < 6; i++) {
        distance = 0
        for (const p of points) {
            rel.subVectors(p, target)
            const needed = Math.max(Math.abs(rel.dot(right)) / tanH, Math.abs(rel.dot(up)) / tanV)
            distance = Math.max(distance, needed + rel.dot(back))
        }
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
        for (const p of points) {
            rel.subVectors(p, target)
            const depth = distance - rel.dot(back)
            minX = Math.min(minX, rel.dot(right) / depth)
            maxX = Math.max(maxX, rel.dot(right) / depth)
            minY = Math.min(minY, rel.dot(up) / depth)
            maxY = Math.max(maxY, rel.dot(up) / depth)
        }
        if (i === 5) break
        target.addScaledVector(right, ((minX + maxX) / 2) * distance)
        target.addScaledVector(up, ((minY + maxY) / 2) * distance)
    }
    return { target, distance }
}
