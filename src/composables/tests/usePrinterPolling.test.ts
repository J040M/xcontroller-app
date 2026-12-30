import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, type Ref } from 'vue'
import { EventEmitter } from '../../utils/eventemitter'
import { printer, setActiveTransport } from '../../init/client'
import * as upload from '../../utils/upload'
import { canReadPositionWhilePrinting, usePrinterPolling } from '../usePrinterPolling'
import type { ITransport } from '../../transport/ITransport'

const NEW_MARLIN = 'FIRMWARE_NAME:Marlin 2.1.2 (Sep 1 2023) PROTOCOL_VERSION:1.0\nok\n'
const OLD_MARLIN = 'FIRMWARE_NAME:Marlin 1.1.9 (Github) PROTOCOL_VERSION:1.0\nok\n'
const BUSY = 'echo:busy: processing\n'

/** Printer stand-in: records commands and answers them unless told not to. */
class FakePrinter extends EventEmitter {
    connectionStatus = true
    hasAttemptedConnection = true
    sent: string[] = []
    firmware = NEW_MARLIN
    mode: 'answer' | 'busy' | 'silent' = 'answer'
    position = { x: 10, y: 20, z: 30 }

    connect(): void {}
    disconnect(): void {}
    configure(): void {}
    sendCommand({ message }: { message: string }): void {
        this.sent.push(message)
        if (this.mode === 'silent') return
        const { x, y, z } = this.position
        const replies: Record<string, [string, unknown]> = {
            M114: [`X:${x}.00 Y:${y}.00 Z:${z}.00 E:0.00 Count X:0 Y:0 Z:0\nok\n`, this.position],
            M105: ['ok T:205.30 /210.00 B:59.80 /60.00 @:0 B@:0\n', { e0: 205, e0_set: 210, bed: 59, bed_set: 60 }],
            M115: [this.firmware, {}],
        }
        // The backend parses a busy reply into zeros.
        const zeros = message === 'M114' ? { x: 0, y: 0, z: 0 } : { e0: 0, e0_set: 0, bed: 0, bed_set: 0 }
        const [raw, body] = this.mode === 'busy' ? [BUSY, zeros] : replies[message]
        this.emit('message', { data: JSON.stringify({ message_type: message, message: JSON.stringify(body), raw_message: raw }) })
    }
    count(command: string): number {
        return this.sent.filter((c) => c === command).length
    }
}

let fake: FakePrinter
let view: VueWrapper
let positionLive: Ref<boolean>

function open(): void {
    view = mount(defineComponent({ setup() { ({ positionLive } = usePrinterPolling()); return () => null } }))
}

beforeEach(() => {
    vi.useFakeTimers()
    fake = new FakePrinter()
    setActiveTransport(fake as unknown as ITransport)
    Object.assign(printer.printerInfo, { status: true, homed: true })
    printer.printerInfo.printStatus.state = 'idle'
    Object.assign(printer.axisPositions, { X: 1, Y: 2, Z: 3 })
    Object.assign(printer.temperatures, { e0: 0, bed: 0 })
})

afterEach(() => {
    view.unmount()
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe('usePrinterPolling', () => {
    it('refreshes temperatures every 10 s, and no position while idle', () => {
        open()
        vi.advanceTimersByTime(35_000)
        expect(fake.count('M105')).toBe(4)
        expect(fake.count('M114')).toBe(0)
        expect(printer.temperatures.e0).toBe(205)
    })

    it('follows the position about every 2 s while printing', () => {
        printer.printerInfo.printStatus.state = 'printing'
        open()
        vi.advanceTimersByTime(20_500)
        expect(fake.count('M114')).toBeGreaterThanOrEqual(8)
        expect(fake.count('M114')).toBeLessThanOrEqual(11)
        expect(printer.axisPositions).toMatchObject({ X: 10, Y: 20, Z: 30 })
        expect(positionLive.value).toBe(true)
    })

    it('follows a print that was already running when we connected', () => {
        printer.printerInfo.printStatus.state = 'printing'
        printer.printerInfo.homed = false
        open()
        vi.advanceTimersByTime(5_000)
        expect(fake.count('M114')).toBeGreaterThan(0)
    })

    it('never asks for the position mid-print on firmware that would stall', () => {
        fake.firmware = OLD_MARLIN
        printer.printerInfo.printStatus.state = 'printing'
        open()
        vi.advanceTimersByTime(60_000)
        expect(fake.count('M114')).toBe(0)
        expect(fake.count('M105')).toBeGreaterThan(4)
        expect(positionLive.value).toBe(false)
    })

    it('sends nothing while offline, uploading or hidden', () => {
        printer.printerInfo.printStatus.state = 'printing'
        open()
        printer.printerInfo.status = false
        vi.advanceTimersByTime(30_000)
        printer.printerInfo.status = true

        const uploading = vi.spyOn(upload, 'isUploading').mockReturnValue(true)
        vi.advanceTimersByTime(30_000)
        uploading.mockReturnValue(false)

        const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        vi.advanceTimersByTime(30_000)
        expect(fake.sent).toEqual([])

        hidden.mockReturnValue('visible')
        vi.advanceTimersByTime(1_000)
        expect(fake.sent.length).toBeGreaterThan(0)
    })

    it('stops when the view closes', () => {
        open()
        vi.advanceTimersByTime(1_000)
        view.unmount()
        const before = fake.sent.length
        vi.advanceTimersByTime(60_000)
        expect(fake.sent.length).toBe(before)
    })

    it('keeps a single request outstanding when no reply comes', () => {
        fake.mode = 'silent'
        printer.printerInfo.printStatus.state = 'printing'
        open()
        vi.advanceTimersByTime(59_000)
        expect(fake.sent.length).toBe(1)
    })

    it('keeps the last values and backs off while the printer is busy', () => {
        printer.printerInfo.printStatus.state = 'printing'
        open()
        vi.advanceTimersByTime(5_000)
        const before = fake.sent.length
        fake.mode = 'busy'
        fake.position = { x: 50, y: 60, z: 70 }
        vi.advanceTimersByTime(15 * 60_000)

        expect(printer.axisPositions).toMatchObject({ X: 10, Y: 20, Z: 30 })
        expect(printer.temperatures.e0).toBe(205)
        expect(positionLive.value).toBe(false)
        // Marlin holds 4 commands plus 128 bytes (21 more) before losing data.
        expect(fake.sent.length - before).toBeLessThanOrEqual(25)

        fake.mode = 'answer'
        vi.advanceTimersByTime(65_000)
        expect(printer.axisPositions).toMatchObject({ X: 50, Y: 60, Z: 70 })
    })

    it('retries a position that was missed while homing, then goes quiet', () => {
        open()
        vi.advanceTimersByTime(1_000)
        fake.mode = 'busy'
        printer.getAxisPosition()
        expect(printer.axisPositions).toMatchObject({ X: 1, Y: 2, Z: 3 })

        fake.mode = 'answer'
        vi.advanceTimersByTime(10_000)
        expect(printer.axisPositions).toMatchObject({ X: 10, Y: 20, Z: 30 })
        const settled = fake.count('M114')
        vi.advanceTimersByTime(30_000)
        expect(fake.count('M114')).toBe(settled)
    })
})

describe('canReadPositionWhilePrinting', () => {
    it.each([
        ['Marlin 1.1.6.2 BL (Github)', false],
        ['Marlin V1; Sprinter/grbl mashup for gen6', false],
        ['Marlin 2.0.4 (Feb 1 2020)', false],
        ['Marlin bugfix-2.0.x (Jan 1 2020)', false],
        ['Marlin 2.0.5 (Mar 31 2020)', true],
        ['Marlin 2.0.9.3 (Dec 25 2021)', true],
        ['Marlin 2.1.2 (Sep 1 2023)', true],
        ['Klipper FIRMWARE_VERSION:v0.12.0', true],
    ])('%s → %s', (name, allowed) => {
        expect(canReadPositionWhilePrinting(`FIRMWARE_NAME:${name}\nok\n`)).toBe(allowed)
    })
})
