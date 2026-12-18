/**
 * src/edit/errata.ts —— 导出通道二：勘误表（.xlsx / .csv）（B5）。
 *
 * 口径（v1.7 §8「两条导出通道」）：
 *  - 列固定为 位置 / 原文 / 建议 / 依据 / 级别（ERRATA_HEADER）；
 *  - xlsx 用 src/util/zip.ts 的 zipWrite 写最小可读工作簿（inlineStr，不依赖第三方）；
 *  - CSV：UTF-8 BOM + `\n`，字段含逗号 / 引号 / 换行 / 行首行尾空白时加引号（内部引号翻倍）；
 *  - errataRowsFromChanges：位置默认 = `blockId [charStart,charEnd)`，级别取 ChangeRecord.severity（缺省 'minor'）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { zipWrite } from '../util/zip.ts'
import { escapeXml } from './docx-track.ts'
import type { ChangeRecord } from './types.ts'

export const ERRATA_HEADER = ['位置', '原文', '建议', '依据', '级别'] as const

export interface ErrataRow {
  位置: string
  原文: string
  建议: string
  依据: string
  级别: string
}

const COLS = ['A', 'B', 'C', 'D', 'E'] as const

function cellRef(col: string, row: number): string { return `${col}${row}` }

function inlineCell(ref: string, text: string): string {
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`
}

/** 最小可读 xlsx（单表 Sheet1，inlineStr）。 */
export function buildErrataXlsx(rows: ErrataRow[]): Buffer {
  const all: string[][] = [[...ERRATA_HEADER], ...rows.map(r => [r.位置, r.原文, r.建议, r.依据, r.级别])]
  const sheetRows = all.map((cells, ri) => {
    const rowNo = ri + 1
    const body = cells.map((v, ci) => inlineCell(cellRef(COLS[ci]!, rowNo), v ?? '')).join('')
    return `<row r="${rowNo}">${body}</row>`
  }).join('')
  const lastRef = `E${all.length}`
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${lastRef}"/><sheetData>${sheetRows}</sheetData></worksheet>`
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="勘误表" sheetId="1" r:id="rId1"/></sheets></workbook>`
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`
  const parts: [string, string][] = [
    ['[Content_Types].xml', contentTypes],
    ['_rels/.rels', rootRels],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', wbRels],
    ['xl/worksheets/sheet1.xml', sheet],
  ]
  return zipWrite(parts.map(([name, text]) => ({ name, data: Buffer.from(text, 'utf8'), method: 'deflate' as const })))
}

export function writeErrataXlsx(outPath: string, rows: ErrataRow[]): void {
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, buildErrataXlsx(rows))
}

// ------------------------------------------------------------------ CSV

export function csvField(s: string): string {
  const v = s ?? ''
  if (/[",\n\r]/.test(v) || v !== v.trim()) return '"' + v.replace(/"/g, '""') + '"'
  return v
}

/** UTF-8 BOM + `\n` 行尾；首行表头。 */
export function buildErrataCsv(rows: ErrataRow[]): Buffer {
  const lines = [[...ERRATA_HEADER].join(','), ...rows.map(r => [r.位置, r.原文, r.建议, r.依据, r.级别].map(csvField).join(','))]
  return Buffer.from('\uFEFF' + lines.join('\n') + '\n', 'utf8')
}

export function writeErrataCsv(outPath: string, rows: ErrataRow[]): void {
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, buildErrataCsv(rows))
}

// ------------------------------------------------------------------ rows

export function errataRowsFromChanges(
  changes: ChangeRecord[],
  opts?: { locOf?: (c: ChangeRecord) => string },
): ErrataRow[] {
  const locOf = opts?.locOf ?? ((c: ChangeRecord) => `${c.blockId} [${c.charStart},${c.charEnd})`)
  return changes.map(c => ({
    位置: locOf(c),
    原文: c.old,
    建议: c.new,
    依据: c.basis,
    级别: c.severity ?? 'MINOR',
  }))
}
