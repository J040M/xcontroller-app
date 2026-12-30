import { computed, type Ref } from 'vue'
import { printer } from '../init/client'
import type { PrinterStatus } from '../3d-render/printerModel'

/**
 * What the 3D printer view shows besides the position, shared by the desktop
 * and mobile Control views.
 *
 * @param fanPercent - Fan speed set in the view, 0–100
 * @param positionLive - Whether the position is being followed during a print
 */
export function usePrinterViz(fanPercent: Ref<number>, positionLive: Ref<boolean>) {
    const vizStatus = computed<PrinterStatus>(() => ({
        connected: printer.printerInfo.status,
        // A print moves on by itself, so having homed once isn't enough then.
        homed: printer.printerInfo.printStatus.state === 'printing'
            ? positionLive.value
            : printer.printerInfo.homed,
        state: printer.printerInfo.printStatus.state,
        progress: printer.printerInfo.printStatus.progress,
        hotend: printer.temperatures.e0,
        bed: printer.temperatures.bed,
        fan: fanPercent.value / 100,
    }))

    /** Short state for the viewport's corner label, with its text colour. */
    const vizLabel = computed<{ text: string, color: string }>(() => {
        const { connected, homed, state, progress } = vizStatus.value
        if (!connected) return { text: 'Offline', color: 'text-outline' }
        switch (state) {
            case 'printing': return { text: `Printing ${progress}%`, color: 'text-primary-fixed-dim' }
            case 'paused': return { text: `Paused ${progress}%`, color: 'text-tertiary-container' }
            case 'error':
            case 'stopped': return { text: state, color: 'text-error' }
        }
        return homed
            ? { text: 'Ready', color: 'text-primary-fixed-dim' }
            : { text: 'Not homed', color: 'text-secondary-container' }
    })

    return { vizStatus, vizLabel }
}
