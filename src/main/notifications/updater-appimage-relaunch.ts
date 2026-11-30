import { app } from 'electron'
import electronUpdater from 'electron-updater'

/** Install without spawning a competing instance; relaunch only after cleanup. */
export function prepareAppImageRelaunch(): () => void {
  const updater = electronUpdater.autoUpdater
  const originalAutoRun = updater.autoRunAppAfterInstall
  let target = process.env['APPIMAGE']
  const filenameUpdated = (filename: string): void => {
    target = filename
  }
  const cancel = (): void => {
    app.removeListener('will-quit', relaunch)
    updater.removeListener('appimage-filename-updated', filenameUpdated)
    updater.removeListener('error', cancel)
    updater.autoRunAppAfterInstall = originalAutoRun
  }
  const relaunch = (): void => {
    cancel()
    if (target) app.relaunch({ execPath: target, args: [] })
  }
  // BaseUpdater ignores the force-run argument for non-silent installs and
  // consults this property instead. AppImageUpdater's no-run path replaces the
  // image, then invokes it with APPIMAGE_EXIT_AFTER_INSTALL, without booting UI.
  updater.autoRunAppAfterInstall = false
  updater.on('appimage-filename-updated', filenameUpdated)
  updater.on('error', cancel)
  app.once('will-quit', relaunch)
  return cancel
}
