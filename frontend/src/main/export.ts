import { app, dialog, ipcMain, shell } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { SaveCsvResult } from '../shared/export'

export function registerExportHandlers(getWindow: () => BrowserWindow | undefined): void {
  let lastFolder: string | undefined
  let selectedFolder: { senderId: number; path: string } | undefined
  let dialogBusy = false

  function senderWindow(event: IpcMainInvokeEvent): BrowserWindow {
    const window = getWindow()
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    ) {
      throw new Error('Недоступная команда')
    }
    return window
  }

  ipcMain.handle('export:choose-folder', async (event): Promise<string | null> => {
    const window = senderWindow(event)
    if (dialogBusy) return null

    dialogBusy = true
    try {
      const currentFolder =
        selectedFolder?.senderId === event.sender.id ? selectedFolder.path : undefined
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: 'Выбрать папку сохранения',
        defaultPath: currentFolder ?? lastFolder ?? app.getPath('documents'),
        properties: ['openDirectory', 'createDirectory']
      })
      const folder = filePaths[0]
      if (canceled || !folder) return null

      selectedFolder = { senderId: event.sender.id, path: folder }
      return folder
    } finally {
      dialogBusy = false
    }
  })

  ipcMain.handle(
    'export:save-csv',
    async (
      event,
      filename: unknown,
      contents: unknown,
      folder?: unknown
    ): Promise<SaveCsvResult> => {
      const window = senderWindow(event)
      if (
        typeof filename !== 'string' ||
        !/^.{1,120}\.csv$/i.test(filename) ||
        /[<>:"/\\|?*]/.test(filename) ||
        Array.from(filename).some((character) => character.charCodeAt(0) < 32) ||
        /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])\s*\./i.test(filename) ||
        typeof contents !== 'string' ||
        Buffer.byteLength(contents, 'utf8') > 64 * 1024 * 1024
      ) {
        return { status: 'error', message: 'Проверьте имя файла и объём данных.' }
      }
      if (
        folder !== undefined &&
        (typeof folder !== 'string' ||
          selectedFolder?.senderId !== event.sender.id ||
          folder !== selectedFolder.path)
      ) {
        return { status: 'error', field: 'folder', message: 'Выберите папку сохранения ещё раз.' }
      }
      if (dialogBusy) return { status: 'error', message: 'Окно выбора уже открыто.' }
      dialogBusy = true

      try {
        let filePath: string
        if (typeof folder === 'string') {
          filePath = join(folder, filename)
          await writeFile(filePath, contents, { encoding: 'utf8', flag: 'wx' })
        } else {
          const result = await dialog.showSaveDialog(window, {
            title: 'Сохранить результаты сбора',
            defaultPath: join(lastFolder ?? app.getPath('documents'), filename),
            filters: [{ name: 'CSV', extensions: ['csv'] }],
            properties: ['showOverwriteConfirmation']
          })
          if (result.canceled || !result.filePath) return { status: 'cancelled' }
          filePath = result.filePath

          if (extname(filePath).toLowerCase() !== '.csv') {
            return { status: 'error', message: 'Сохраните файл с расширением .csv.' }
          }
          await writeFile(filePath, contents, 'utf8')
        }
        lastFolder = dirname(filePath)
        return { status: 'saved', filename: basename(filePath), folder: lastFolder }
      } catch (error: unknown) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined
        if (folder !== undefined && code === 'EEXIST') {
          return {
            status: 'error',
            field: 'filename',
            message: 'Файл уже существует. Введите другое имя.'
          }
        }
        if (
          folder !== undefined &&
          (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT' || code === 'ENOTDIR')
        ) {
          return {
            status: 'error',
            field: 'folder',
            message: 'Нет доступа к этой папке. Выберите другую папку.'
          }
        }
        return {
          status: 'error',
          message: 'Проверьте доступ к папке и закройте файл, если он открыт.'
        }
      } finally {
        dialogBusy = false
      }
    }
  )

  ipcMain.handle('export:open-folder', async (event): Promise<boolean> => {
    senderWindow(event)
    return lastFolder ? (await shell.openPath(lastFolder)) === '' : false
  })
}
