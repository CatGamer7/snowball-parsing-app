/** Independent CSV reader used to compare the saved file with real API records. */
export function parseCsv(text, delimiter = ';') {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  let afterQuote = false
  let start = true
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (char !== '"') field += char
      else if (text[index + 1] === '"') {
        field += '"'
        index++
      } else {
        quoted = false
        afterQuote = true
      }
      continue
    }
    if (char === '"' && start) {
      quoted = true
      start = false
      continue
    }
    if (char === delimiter || char === '\r' || char === '\n') {
      row.push(field)
      field = ''
      afterQuote = false
      start = true
      if (char !== delimiter) {
        if (char === '\r' && text[index + 1] === '\n') index++
        rows.push(row)
        row = []
      }
      continue
    }
    if (afterQuote || char === '"') throw new Error('Invalid CSV quoting')
    field += char
    start = false
  }
  if (quoted) throw new Error('Unterminated CSV cell')
  if (row.length || field.length || afterQuote) rows.push([...row, field])
  return rows
}

/** Spreadsheet safety is part of the export contract, not an API text mutation. */
export function spreadsheetText(text) {
  const first = text.trimStart().charAt(0)
  const controlStart = ['\t', '\r', '\n'].includes(text.charAt(0))
  const formulaStart = first !== '' && [...'=+-@＝＋－＠'].includes(first)
  return controlStart || formulaStart ? "'" + text : text
}
