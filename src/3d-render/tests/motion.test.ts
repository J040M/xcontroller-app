import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import { SmoothPosition, fitView } from '../motion'

const FRAME = 1 / 60

function run(pos: SmoothPosition, seconds: number, each?: () => void): void {
    for (let t = 0; t < seconds; t += FRAME) {
        pos.step(FRAME)
        each?.()
    }
}

describe('SmoothPosition', () => {
    it('travels to the target instead of jumping, and lands on it exactly', () => {
        const pos = new SmoothPosition()
        pos.moveTo(10, 0, 0)
        pos.step(FRAME)
        expect(pos.current.x).toBeGreaterThan(0)
        expect(pos.current.x).toBeLessThan(2)

        run(pos, 1.5)
        expect(pos.current.toArray()).toEqual([10, 0, 0])
        expect(pos.step(FRAME)).toBe(false)
    })

    it('moves in a straight line without overshooting', () => {
        const pos = new SmoothPosition()
        pos.moveTo(200, 100, 50)
        let last = 0
        run(pos, 3, () => {
            expect(pos.current.y).toBeCloseTo(pos.current.x / 2, 6)
            expect(pos.current.z).toBeCloseTo(pos.current.x / 4, 6)
            expect(pos.current.x).toBeGreaterThanOrEqual(last)
            expect(pos.current.x).toBeLessThanOrEqual(200)
            last = pos.current.x
        })
        expect(pos.current.toArray()).toEqual([200, 100, 50])
    })

    it('respects the speed cap on long moves', () => {
        const pos = new SmoothPosition(0.2, 100)
        const before = new THREE.Vector3()
        pos.moveTo(400, 0, 0)
        run(pos, 3, () => {
            expect(pos.current.distanceTo(before) / FRAME).toBeLessThanOrEqual(100.001)
            before.copy(pos.current)
        })
    })

    it('can be retargeted mid-move without a jump', () => {
        const pos = new SmoothPosition()
        const before = new THREE.Vector3()
        pos.moveTo(100, 0, 0)
        run(pos, 0.2)
        before.copy(pos.current)
        pos.moveTo(0, 80, 0)
        pos.step(FRAME)
        expect(pos.current.distanceTo(before)).toBeLessThan(260 * FRAME * 1.5)
        run(pos, 3)
        expect(pos.current.toArray()).toEqual([0, 80, 0])
    })

    it('stays stable when frames are far apart', () => {
        const pos = new SmoothPosition()
        pos.moveTo(50, 0, 0)
        for (let i = 0; i < 40; i++) {
            pos.step(0.1)
            expect(pos.current.x).toBeLessThanOrEqual(50)
        }
        expect(pos.current.x).toBe(50)
    })

    it('snaps without animating', () => {
        const pos = new SmoothPosition()
        pos.moveTo(100, 0, 0)
        run(pos, 0.1)
        pos.snapTo(5, 6, 7)
        expect(pos.current.toArray()).toEqual([5, 6, 7])
        expect(pos.step(FRAME)).toBe(false)
    })
})

describe('fitView', () => {
    it.each([16 / 9, 4 / 3, 0.6])('keeps every point in view and centred at aspect %s', (aspect) => {
        const points: THREE.Vector3[] = []
        for (const x of [0, 200]) for (const y of [-40, 320]) for (const z of [-200, 200]) points.push(new THREE.Vector3(x, y, z))
        const direction = new THREE.Vector3(-0.5, 0.45, 0.75).normalize()
        const { target, distance } = fitView(points, direction, 32, aspect)

        const camera = new THREE.PerspectiveCamera(32, aspect, 1, 10000)
        camera.position.copy(target).addScaledVector(direction, distance)
        camera.lookAt(target)
        camera.updateMatrixWorld()
        const seen = new THREE.Box3().setFromPoints(points.map((p) => p.clone().project(camera)))

        expect(Math.max(seen.max.x, -seen.min.x, seen.max.y, -seen.min.y)).toBeLessThanOrEqual(1)
        expect(Math.max(seen.max.x, seen.max.y)).toBeGreaterThan(0.85)
        expect(seen.max.x).toBeCloseTo(-seen.min.x, 1)
        expect(seen.max.y).toBeCloseTo(-seen.min.y, 1)
    })
})
