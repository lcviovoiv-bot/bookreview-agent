#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/gen_docx.py —— 可选工具：用 python-docx 生成 fixtures/sample-book.docx（B0-04）。

定位：
  - 提交入库的 fixtures/sample-book.docx 由 tools/make-fixtures.ts 用 zipWrite 直接拼装（零第三方依赖，确定性）。
  - 本脚本是**等价的可选路径**：若本机 python-docx 可用，可用它从 sample-book.md 重新生成同一份样书的 docx
    形态（Heading 1 / Heading 2 / 正文段落 / 表格 / 真实脚注），用来对照或手工修补。
  - 没有 python-docx 时脚本以退出码 2 退出并提示改用 `node tools/make-fixtures.ts`，不会破坏已入库的 docx。

用法：
  python3 tools/gen_docx.py                          # 读 fixtures/sample-book.md → 写 fixtures/sample-book.docx
  python3 tools/gen_docx.py --check                  # 只校验现有 fixtures/sample-book.docx 可被 python-docx 打开
  python3 tools/gen_docx.py --src path.md --out path.docx
  python3 tools/gen_docx.py --help

注意：python-docx 写出的 zip 带当前时间戳，**不是逐字节确定性的**；提交版 docx 以 make-fixtures.ts 的产物为准。
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_MD = os.path.join(ROOT, 'fixtures', 'sample-book.md')
DEFAULT_DOCX = os.path.join(ROOT, 'fixtures', 'sample-book.docx')

FOOTNOTE_RE = re.compile(r'\[\^(\d+)\]')


def _fail(msg):
    sys.stderr.write(msg + '\n')
    sys.exit(1)


def _import_docx():
    try:
        import docx  # type: ignore
        from docx.oxml.ns import qn  # type: ignore
        from docx.oxml import OxmlElement  # type: ignore
        return docx, qn, OxmlElement
    except Exception as exc:  # pragma: no cover - depends on local env
        sys.stderr.write('python-docx 不可用（%s）。\n' % exc)
        sys.stderr.write('请改用 `node tools/make-fixtures.ts` 生成 fixtures/sample-book.docx（零依赖路径）。\n')
        sys.exit(2)


def _set_east_asia(style, font_name='宋体'):
    docx, qn, _ = _import_docx()
    rpr = style.element.get_or_add_rPr()
    rfonts = rpr.find(qn('w:rFonts'))
    if rfonts is None:
        rfonts = docx.oxml.OxmlElement('w:rFonts')
        rpr.append(rfonts)
    rfonts.set(qn('w:eastAsia'), font_name)


def _add_footnote_ref(paragraph, footnote_id):
    """在 paragraph 末尾追加一个 w:footnoteReference run（Word 用真实脚注关系渲染）。"""
    docx, qn, OxmlElement = _import_docx()
    run = paragraph.add_run()
    rpr = OxmlElement('w:rPr')
    rstyle = OxmlElement('w:rStyle')
    rstyle.set(qn('w:val'), 'FootnoteReference')
    rpr.append(rstyle)
    run._r.append(rpr)
    ref = OxmlElement('w:footnoteReference')
    ref.set(qn('w:id'), str(footnote_id))
    run._r.append(ref)


def parse_md(md_text):
    """把 sample-book.md 的块序列解析出来（只覆盖本工具需要的语法：h1/h2/p/table/quote/code/ref/footnote）。"""
    lines = md_text.split('\n')
    blocks = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1
            continue
        if line.startswith('### '):
            blocks.append(('h3', line[4:].strip()))
            i += 1
        elif line.startswith('## '):
            blocks.append(('h2', line[3:].strip()))
            i += 1
        elif line.startswith('# '):
            blocks.append(('h1', line[2:].strip()))
            i += 1
        elif line.startswith('```'):
            lang = line[3:].strip()
            buf = []
            i += 1
            while i < len(lines) and not lines[i].startswith('```'):
                buf.append(lines[i])
                i += 1
            i += 1
            blocks.append(('code', (lang, buf)))
        elif line.startswith('> '):
            buf = []
            while i < len(lines) and lines[i].startswith('> '):
                buf.append(lines[i][2:])
                i += 1
            blocks.append(('quote', buf))
        elif line.startswith('|'):
            rows = []
            while i < len(lines) and lines[i].startswith('|'):
                cells = [c.strip() for c in lines[i].strip().strip('|').split('|')]
                if not all(re.fullmatch(r':?-{2,}:?', c or '---') for c in cells):
                    rows.append(cells)
                i += 1
            blocks.append(('table', rows))
        elif re.match(r'^\[\^(\d+)\]:\s*', line):
            m = re.match(r'^\[\^(\d+)\]:\s*(.*)$', line)
            blocks.append(('footnote', (int(m.group(1)), m.group(2))))
            i += 1
        elif re.match(r'^\[(\d+)\]\s+', line):
            blocks.append(('ref', line))
            i += 1
        else:
            buf = [line]
            i += 1
            while i < len(lines) and lines[i].strip() and not re.match(r'^(#|```|>|\||\[\^|\[\d+\])', lines[i]):
                buf.append(lines[i])
                i += 1
            blocks.append(('p', ' '.join(s.strip() for s in buf)))
    return blocks


def _ensure_footnote_styles(doc):
    """python-docx 默认模板通常自带 FootnoteText / FootnoteReference 样式；缺失就补样式引用（不致命）。"""
    styles = doc.styles
    names = set()
    for s in styles:
        try:
            names.add(s.style_id)
        except Exception:
            pass
    return names


def _append_footnotes_part(doc, footnotes):
    """往 package 里注入 word/footnotes.xml + content-type override + relationship（python-docx 不自带脚注部件）。"""
    docx, qn, OxmlElement = _import_docx()
    from docx.opc.part import Part
    from docx.opc.packuri import PackURI

    W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
    pieces = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<w:footnotes xmlns:w="%s">' % W,
        '<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>',
        '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>',
    ]
    for fid, text in sorted(footnotes):
        esc = text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
        pieces.append(
            '<w:footnote w:id="%d"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>'
            '<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>'
            '<w:r><w:t xml:space="preserve"> %s</w:t></w:r></w:p></w:footnote>' % (fid, esc)
        )
    pieces.append('</w:footnotes>')
    blob = ''.join(pieces).encode('utf-8')
    partname = PackURI('/word/footnotes.xml')
    ct = 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml'
    RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes'
    part = Part(partname, ct, blob, doc.part.package)
    doc.part.relate_to(part, RT)


def build_docx(md_path=DEFAULT_MD, out_path=DEFAULT_DOCX):
    docx, qn, OxmlElement = _import_docx()
    with open(md_path, 'r', encoding='utf-8') as fh:
        md_text = fh.read()
    blocks = parse_md(md_text)
    doc = docx.Document()
    _ensure_footnote_styles(doc)
    footnotes = [b[1] for b in blocks if b[0] == 'footnote']

    for kind, payload in blocks:
        if kind == 'h1':
            doc.add_heading(payload, level=1)
        elif kind == 'h2':
            doc.add_heading(payload, level=2)
        elif kind == 'h3':
            doc.add_heading(payload, level=3)
        elif kind == 'p':
            para = doc.add_paragraph()
            # 把 [^N] 标记切成 文本 + 脚注引用 run
            pos = 0
            for m in FOOTNOTE_RE.finditer(payload):
                if m.start() > pos:
                    para.add_run(payload[pos:m.start()])
                _add_footnote_ref(para, int(m.group(1)))
                pos = m.end()
            if pos < len(payload):
                para.add_run(payload[pos:])
        elif kind == 'ref':
            doc.add_paragraph(payload)
        elif kind == 'quote':
            for ln in payload:
                doc.add_paragraph(ln, style='Intense Quote' if 'Intense Quote' in [s.name for s in doc.styles] else 'Quote')
        elif kind == 'code':
            for ln in payload[1]:
                doc.add_paragraph(ln)
        elif kind == 'table':
            rows = payload
            if not rows:
                continue
            ncol = max(len(r) for r in rows)
            table = doc.add_table(rows=0, cols=ncol)
            table.style = 'Table Grid'
            for r in rows:
                cells = table.add_row().cells
                for j in range(ncol):
                    cells[j].text = r[j] if j < len(r) else ''
        elif kind == 'footnote':
            pass  # 脚注正文进 footnotes.xml
        else:  # pragma: no cover
            _fail('unknown block kind: %s' % kind)

    if footnotes:
        _append_footnotes_part(doc, footnotes)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    doc.save(out_path)
    return out_path, len(blocks), len(footnotes)


def check_docx(path=DEFAULT_DOCX):
    docx, _, _ = _import_docx()
    d = docx.Document(path)
    styles = {}
    for p in d.paragraphs:
        name = p.style.name if p.style is not None else ''
        styles[name] = styles.get(name, 0) + 1
    print('ok: %s  paragraphs=%d  tables=%d  headings=%s' % (path, len(d.paragraphs), len(d.tables), {k: v for k, v in styles.items() if k.startswith('Heading')}))
    if len(d.tables) < 1:
        _fail('expected at least 1 table')
    if not any(k.startswith('Heading 1') for k in styles):
        _fail('expected Heading 1 paragraphs')
    return 0


def main(argv):
    args = list(argv[1:])
    if '--help' in args or '-h' in args:
        print(__doc__)
        return 0
    src, out, check_only = DEFAULT_MD, DEFAULT_DOCX, False
    i = 0
    while i < len(args):
        a = args[i]
        if a == '--check':
            check_only = True
        elif a == '--src' and i + 1 < len(args):
            src = args[i + 1]
            i += 1
        elif a == '--out' and i + 1 < len(args):
            out = args[i + 1]
            i += 1
        else:
            _fail('unknown argument: %s (use --help)' % a)
        i += 1
    if check_only:
        return check_docx(out)
    path, nblocks, nfn = build_docx(src, out)
    print('wrote %s  blocks=%d footnotes=%d' % (path, nblocks, nfn))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
