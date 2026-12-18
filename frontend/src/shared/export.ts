export type SaveCsvResult =
  | { status: 'saved'; filename: string; folder: string }
  | { status: 'cancelled' }
  | { status: 'error'; message: string; field?: 'filename' | 'folder' }

export interface ExportApi {
  chooseExportFolder: () => Promise<string | null>
  saveCsv: (filename: string, contents: string, folder?: string) => Promise<SaveCsvResult>
  openExportFolder: () => Promise<boolean>
}
