#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/gen_docx.py —— 可选工具：用 python-docx 把 sample-book.md 转成 docx 形态（B0-04）。

定位：
  - 提交入库的 fixtures/sample-book.docx **只由** tools/make-fixtures.ts 用 zipWrite 拼装（零第三方依赖，确定性）。
  - 本脚本是等价的 python-docx 可选路径 / 校验工具：用来对照、或在临时目录里重新生成一份相同内容的 docx。
  - 没有 python-docx 时脚本以退出码 2 退出并提示改用 `node tools/make-fixtures.ts`。

安全护栏（rev-b0-04 D1）：
  - 默认**不写仓库**：无 `--out` 时输出到系统临时目录 `<tmp>/sample-book.pydocx.docx`（绝不碰 fixtures/）。
  - 要写仓库必须同时给 `--out fixtures/sample-book.docx --force`；缺 `--force` 一律拒绝并提示
    「提交版 docx 由 node tools/make-fixtures.ts 生成」。
  - 即使给了 `--force`，写前还会校验：目标文件当前 sha256 必须 === 当前确定性产物（make-fixtures.ts 的
    buildSampleBookDocx 现场重算）的 sha256；不一致（文件缺失 / 已被别的东西改过 / 算不出）→ 拒绝并给出同样提示。
  - 每次写入后都会打印输出文件的 sha256；`--check` 也会打印当前 sha256（并标注是否等于确定性产物）。

用法：
  python3 tools/gen_docx.py                                  # 读 fixtures/sample-book.md → 写 <tmp>/sample-book.pydocx.docx（不碰仓库）
  python3 tools/gen_docx.py --check                          # 只校验 fixtures/sample-book.docx 可被 python-docx 打开 + 打印 sha256
  python3 tools/gen_docx.py --out /tmp/x.docx                # 显式写到仓库外的任意路径
  python3 tools/gen_docx.py --out fixtures/sample-book.docx --force   # 有意覆盖仓库提交版（写前做 sha256 守卫）
  python3 tools/gen_docx.py --src fixtures/sample-book.md --out /tmp/x.docx
  python3 tools/gen_docx.py --help

注意：python-docx 写出的 zip 带当前时间戳，**不是逐字节确定性的**；提交版 docx 以 make-fixtures.ts 的产物为准。
"""
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO_FIXTURES = os.path.join(ROOT, 'fixtures')
DEFAULT_MD = os.path.join(REPO_FIXTURES, 'sample-book.md')
REPO_DOCX = os.path.join(REPO_FIXTURES, 'sample-book.docx')
# 默认输出：系统临时目录（非仓库路径），不会覆盖任何入库文件。
DEFAULT_OUT = os.path.join(tempfile.gettempdir(), 'sample-book.pydocx.docx')

REPO_HINT = '提交版 docx 由 node tools/make-fixtures.ts 生成（确定性 zipWrite 路径）；本脚本默认只写临时目录。'

FOOTNOTE_RE = re.compile(r'\[\^(\d+)\]')

# 用 node 现场重算确定性 docx 的 sha256（只 import tools/make-fixtures.ts，不写盘）。
_NODE_SHA_SCRIPT = (
    "const m = await import(process.argv[1]);"
    "const { createHash } = await import('node:crypto');"
    "const buf = m.buildSampleBookDocx(m.buildBookBlocks());"
    "process.stdout.write(createHash('sha256').update(buf).digest('hex'));"
)


def _fail(msg, code=1):
    sys.stderr.write(msg + '\n')
    sys.exit(code)


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def _find_node():
    """找一个能跑 TS 的 node：--node / env BOOKREVIEW_NODE / PATH / DSH 自带运行时。"""
    cands = []
    env_node = os.environ.get('BOOKREVIEW_NODE')
    if env_node:
        cands.append(env_node)
    w = shutil.which('node')
    if w:
        cands.append(w)
    home = os.path.expanduser('~')
    cands.append(os.path.join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node'))
    for c in cands:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return c
    return None


def _deterministic_docx_sha256():
    """当前确定性产物（make-fixtures.ts 的 buildSampleBookDocx）的 sha256；算不出返回 None。"""
    node = _find_node()
    if not node:
        return None
    mk = os.path.join(ROOT, 'tools', 'make-fixtures.ts')
    if not os.path.isfile(mk):
        return None
    url = 'file://' + mk.replace(os.sep, '/')
    try:
        r = subprocess.run([node, '--input-type=module', '-e', _NODE_SHA_SCRIPT, url],
                           capture_output=True, text=True, timeout=120)
    except Exception:
        return None
    out = (r.stdout or '').strip()
    if r.returncode != 0 or not re.fullmatch(r'[0-9a-f]{64}', out or ''):
        return None
    return out


def _is_inside_repo(path):
    """目标是否落在仓库目录内（含 fixtures/ 及其它仓库路径）。"""
    try:
        real = os.path.realpath(os.path.abspath(path))
        root = os.path.realpath(ROOT)
        return real == root or real.startswith(root + os.sep)
    except Exception:
        return True  # 保守：判不准就当成仓库路径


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


def _append_footnotes_part(doc, footnotes):
    """往 package 里注入 word/footnotes.xml + content-type override + relationship（python-docx 不自带脚注部件）。"""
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


def build_docx(md_path=DEFAULT_MD, out_path=None):
    """从 md 生成 docx 到 out_path（缺省 = 系统临时目录，不碰仓库）。返回 (out_path, nblocks, nfootnotes)。"""
    docx, qn, OxmlElement = _import_docx()
    if out_path is None:
        out_path = DEFAULT_OUT
    with open(md_path, 'r', encoding='utf-8') as fh:
        md_text = fh.read()
    blocks = parse_md(md_text)
    doc = docx.Document()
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


def check_docx(path=None):
    """校验 docx 可被 python-docx 打开；打印段落/表格/标题统计 + 当前 sha256 + 是否 == 确定性产物。"""
    docx, _, _ = _import_docx()
    if path is None:
        path = REPO_DOCX
    d = docx.Document(path)
    styles = {}
    for p in d.paragraphs:
        name = p.style.name if p.style is not None else ''
        styles[name] = styles.get(name, 0) + 1
    cur = _sha256_file(path)
    det = _deterministic_docx_sha256()
    print('ok: %s  paragraphs=%d  tables=%d  headings=%s' % (
        path, len(d.paragraphs), len(d.tables), {k: v for k, v in styles.items() if k.startswith('Heading')}))
    print('sha256: %s' % cur)
    if det is None:
        print('deterministic: (未找到 node 或 make-fixtures.ts，未比对)')
    elif cur == det:
        print('deterministic: MATCH (%s)' % det)
    else:
        print('deterministic: MISMATCH — 当前文件不是 node tools/make-fixtures.ts 的确定性产物（deterministic=%s）；'
              '若在仓库内请重跑 node tools/make-fixtures.ts 还原' % det)
    if len(d.tables) < 1:
        _fail('expected at least 1 table')
    if not any(k.startswith('Heading 1') for k in styles):
        _fail('expected Heading 1 paragraphs')
    return 0


def _guard_repo_write(out_path, force):
    """写仓库前的护栏。通过则返回；不通过直接 _fail（stderr + exit 1）。"""
    if not _is_inside_repo(out_path):
        return
    if not force:
        _fail('拒绝写入仓库路径：%s\n'
              '  %s\n'
              '  如确要覆盖仓库提交版，请显式加 --force（写前还会做 sha256 守卫）；否则请省略 --out（默认写 %s）。'
              % (out_path, REPO_HINT, DEFAULT_OUT))
    det = _deterministic_docx_sha256()
    if det is None:
        _fail('拒绝写入仓库路径：无法计算当前确定性产物的 sha256（未找到 node 或 tools/make-fixtures.ts 不可用）。\n  %s' % REPO_HINT)
    if not os.path.isfile(out_path):
        _fail('拒绝写入仓库路径：目标文件不存在（%s）。\n  %s\n  请先运行 node tools/make-fixtures.ts 重建。' % (out_path, REPO_HINT))
    cur = _sha256_file(out_path)
    if cur != det:
        _fail('拒绝写入仓库路径：目标当前 sha256=%s != 确定性产物 sha256=%s。\n  %s\n  请先运行 node tools/make-fixtures.ts 重建再决定是否覆盖。'
              % (cur, det, REPO_HINT))


def main(argv):
    args = list(argv[1:])
    if '--help' in args or '-h' in args:
        print(__doc__)
        return 0
    src, out, check_only, force = DEFAULT_MD, None, False, False
    i = 0
    while i < len(args):
        a = args[i]
        if a == '--check':
            check_only = True
        elif a == '--force':
            force = True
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
        # --check 只读：默认校验 fixtures/sample-book.docx；给了 --out 就校验那个文件
        return check_docx(out if out else REPO_DOCX)

    if out is None:
        out = DEFAULT_OUT  # 默认写临时目录，绝不碰仓库
    _guard_repo_write(out, force)
    path, nblocks, nfn = build_docx(src, out)
    print('wrote %s  blocks=%d footnotes=%d' % (path, nblocks, nfn))
    print('sha256: %s' % _sha256_file(path))
    if _is_inside_repo(path):
        print('note: 已写入仓库路径（显式 --force）。提交版以 node tools/make-fixtures.ts 的确定性产物为准。')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
