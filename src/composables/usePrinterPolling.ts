import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { printer } from '../init/client'
import { eventBus } from '../utils/eventbus'
import { useListener } from '../utils/listeners'
import { isUploading } from '../utils/upload'

const TICK = 250
export const POSITION_INTERVAL = 2_000
export const TEMPERATURE_INTERVAL = 10_000

/** Back-off after a request the printer was too busy to answer. */
const RETRY_BASE = 4_000
const RETRY_MAX = 60_000
/** The backend gives up on a reply after 30 s; past this it was lost. */
const REPLY_TIMEOUT = 60_000
/** Give up asking for the firmware version after this many nameless answers. */
const MAX_FIRMWARE_ATTEMPTS = 3

/**
 * Whether M114 can be sent while printing. Marlin before 2.0.5 waits for every
 * queued move to finish before it answers, which stalls the print and leaves
 * blobs on the part. Firmware that isn't Marlin is assumed to be fine.
 */
export function canReadPositionWhilePrinting(firmwareInfo: string): boolean {
    const match = firmwareInfo.match(/FIRMWARE_NAME:\s*Marlin\D*(\d+)(?:\.(\d+))?(?:\.(\d+))?/i)
    if (!match) return true
    const [major, minor, patch] = match.slice(1).map((n) => Number(n ?? 0))
    return major > 2 || (major === 2 && (minor > 0 || patch >= 5))
}

/**
 * Keeps temperatures fresh, and the position while a print is running, for as
 * long as the calling view is mounted and visible.
 *
 * Commands share one serial queue with the user's own and with the print, so
 * this never has more than one request outstanding, stays silent during an
 * upload, and backs off while the printer is busy heating or homing: Marlin
 * can't answer then, and unanswered requests would fill its receive buffer.
 *
 * @returns `positionLive` — true while the position is being followed, i.e. it
 * can be trusted during a print
 */
export function usePrinterPolling(): { positionLive: Ref<boolean> } {
    const positionLive = ref(false)
    let timer: ReturnType<typeof setInterval> | null = null
    let sentAt: number | null = null
    let misses = 0
    let retryAt = 0
    let positionDue = 0
    let temperatureDue = 0
    /** The last position request went unanswered, so what we show is stale. */
    let positionMissed = false
    /** Null until the firmware has told us its version. */
    let positionAllowed: boolean | null = null
    let firmwareAttempts = 0

    function reset(): void {
        sentAt = null
        misses = retryAt = positionDue = temperatureDue = firmwareAttempts = 0
        positionMissed = false
        positionAllowed = null
        positionLive.value = false
    }

    /** Returns whether the printer really answered: it ends with an `ok`. */
    function settle(raw: string): boolean {
        sentAt = null
        const answered = /^ok\b/m.test(raw)
        if (answered) {
            misses = retryAt = 0
        } else {
            retryAt = Date.now() + Math.min(RETRY_MAX, RETRY_BASE * 2 ** Math.floor(misses / 2))
            misses++
        }
        return answered
    }

    useListener(eventBus, 'connection:open', reset)
    useListener(eventBus, 'printer:m105', settle)
    useListener(eventBus, 'printer:m114', (raw: string, hasPosition: boolean) => {
        settle(raw)
        positionMissed = !hasPosition
        positionLive.value = hasPosition && positionAllowed === true
    })
    useListener(eventBus, 'printer:m115', (raw: string) => {
        const answered = settle(raw)
        if (/FIRMWARE_NAME:/i.test(raw)) positionAllowed = canReadPositionWhilePrinting(raw)
        else if (answered && ++firmwareAttempts >= MAX_FIRMWARE_ATTEMPTS) positionAllowed = true
    })

    function tick(): void {
        const { status, homed, printStatus } = printer.printerInfo
        if (!status || isUploading() || document.visibilityState !== 'visible') return

        const now = Date.now()
        if (sentAt !== null) {
            if (now - sentAt < REPLY_TIMEOUT) return
            settle('')
        }
        if (now < retryAt) return

        const follow = printStatus.state === 'printing' ? positionAllowed === true : homed && positionMissed
        if (positionAllowed === null) {
            sentAt = now
            printer.getFirmwareInfo()
        } else if (now >= temperatureDue) {
            sentAt = now
            temperatureDue = now + TEMPERATURE_INTERVAL
            printer.getTemperatures()
        } else if (follow && now >= positionDue) {
            sentAt = now
            positionDue = now + POSITION_INTERVAL
            printer.getAxisPosition()
        }
    }

    onMounted(() => { timer = setInterval(tick, TICK) })
    onBeforeUnmount(() => { if (timer) clearInterval(timer) })

    return { positionLive }
}
