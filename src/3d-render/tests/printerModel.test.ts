import { describe, it, expect } from 'vitest'
import * as THREE from 'three'
import PrinterModel from '../printerModel'

const DIMS = { X: 220, Y: 200, Z: 250 }

/** Where the nozzle tip is, in scene coordinates. */
function nozzle(model: PrinterModel): THREE.Vector3 {
    model.root.updateMatrixWorld(true)
    return model.toolhead.getWorldPosition(new THREE.Vector3())
}

/** Scene position of a printer coordinate, measured on the (moving) bed. */
function onBed(model: PrinterModel, x: number, y: number, z: number): THREE.Vector3 {
    model.root.updateMatrixWorld(true)
    return model.bed.localToWorld(new THREE.Vector3(x, z, -y))
}

describe('PrinterModel', () => {
    it.each([
        [0, 0, 0],
        [220, 200, 250],
        [140, 60, 70],
        [0, 200, 12.5],
    ])('puts the nozzle over the reported coordinate (%s, %s, %s)', (x, y, z) => {
        const model = new PrinterModel(DIMS)
        model.setPosition(x, y, z)
        expect(nozzle(model).distanceTo(onBed(model, x, y, z))).toBeLessThan(1e-6)
    })

    it('moves one part per axis: toolhead X, bed Y, gantry Z', () => {
        const model = new PrinterModel(DIMS)
        model.setPosition(10, 20, 30)
        expect(model.toolhead.position.toArray()).toEqual([10, 0, 0])
        expect(model.bed.position.toArray()).toEqual([0, 0, 20])
        expect(model.gantry.position.toArray()).toEqual([0, 30, 0])
    })

    it('is not mirrored: X right, Y away from the viewer, Z up', () => {
        const model = new PrinterModel(DIMS)
        const origin = onBed(model, 0, 0, 0)
        const x = onBed(model, 1, 0, 0).sub(origin)
        const y = onBed(model, 0, 1, 0).sub(origin)
        const z = onBed(model, 0, 0, 1).sub(origin)
        expect(x.clone().cross(y).distanceTo(z)).toBeLessThan(1e-6)
        expect(y.z).toBeLessThan(0)
    })

    it.each([
        { X: 220, Y: 220, Z: 250 },
        { X: 120, Y: 120, Z: 120 },
        { X: 400, Y: 400, Z: 450 },
        { X: 300, Y: 200, Z: 100 },
    ])('stays inside its framed outline at every corner of $X×$Y×$Z', (dims) => {
        const model = new PrinterModel(dims)
        const frame = new THREE.Box3().setFromPoints(model.framePoints()).expandByScalar(1)
        for (const x of [0, dims.X]) for (const y of [0, dims.Y]) for (const z of [0, dims.Z]) {
            model.setPosition(x, y, z)
            model.root.updateMatrixWorld(true)
            for (const part of [model.bed, model.gantry]) {
                const box = new THREE.Box3().setFromObject(part)
                expect(box.min.x).toBeGreaterThanOrEqual(frame.min.x)
                expect(box.max.x).toBeLessThanOrEqual(frame.max.x)
                expect(box.min.z).toBeGreaterThanOrEqual(frame.min.z)
                expect(box.max.z).toBeLessThanOrEqual(frame.max.z)
                expect(box.max.y).toBeLessThanOrEqual(frame.max.y)
            }
        }
    })
})
