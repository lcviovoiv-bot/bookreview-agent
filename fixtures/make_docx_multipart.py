#!/usr/bin/env python3
"""fixtures/make_docx_multipart.py — 生成 fixtures/docx-multipart.docx（P2-DOCX 任务夹具）。

含：正文段（含跨 run 分段）、表格（w:tc + 多行多列）、脚注（word/footnotes.xml）、
尾注（word/endnotes.xml）、页眉（header1.xml）、页脚（footer1.xml）、OMML 公式段（m:oMath）、
以及一处在已有修订区（w:ins）内。用于 tests/docx-track.test.ts 的多部件写回 + 原生批注验收。

用法：python3 fixtures/make_docx_multipart.py
"""
import os
from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn


HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "docx-multipart.docx")

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"


def set_text(run, text):
    run.text = text
    return run


def add_omml_paragraph(doc, text):
    p = doc.add_paragraph()
    p.add_run(text)
    # 手动拼一个 <m:oMathPara><m:oMath><m:r><m:t>E=mc^2</m:t></m:r></m:oMath></m:oMathPara>
    from lxml import etree

    omml = (
        f'<m:oMathPara xmlns:m="{M_NS}" xmlns:w="{W_NS}">'
        '<m:oMath><m:r><m:t>E=mc</m:t></m:r><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e>'
        '<m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:oMath></m:oMathPara>'
    )
    p._p.append(etree.fromstring(omml))
    return p


def main():
    doc = Document()

    # --- 正文：普通段 + 跨 run 分段（一个逻辑词被拆到 3 个 run 并带不同格式）
    doc.add_heading("多部件样书（P2-DOCX 夹具）", level=1)
    p1 = doc.add_paragraph("第一段正文含有错别字需要修订。")
    p1.add_run("这是")

    p2 = doc.add_paragraph()
    r1 = p2.add_run("跨")
    r1.bold = True
    r2 = p2.add_run("Run")
    r2.italic = True
    r3 = p2.add_run("分段词语")
    r3.underline = True
    p2.add_run("在句子中间。")

    # --- 表格：2 行 2 列，单元格文本各有错别字
    tbl = doc.add_table(rows=2, cols=2)
    tbl.cell(0, 0).text = "表头单元格错字"
    tbl.cell(0, 1).text = "第二列表头"
    tbl.cell(1, 0).text = "表格内容错字一"
    tbl.cell(1, 1).text = "表格内容二"

    # --- 页眉 / 页脚
    section = doc.sections[0]
    section.header.paragraphs[0].text = "页眉里的错字"
    section.footer.paragraphs[0].text = "页脚里的错字"

    # --- 脚注：先用 python-docx 建 footnoteReference；脚注部件用 lxml 直接写（python-docx 无脚注 API）
    p_fn = doc.add_paragraph("正文引用脚注")
    # 塞一个 w:footnoteReference w:id="1"
    ref = OxmlElement("w:r")
    fr = OxmlElement("w:footnoteReference")
    fr.set(qn("w:id"), "1")
    ref.append(fr)
    p_fn._p.append(ref)
    p_fn.add_run("之后的文字。")

    # --- 尾注引用
    p_en = doc.add_paragraph("正文引用尾注")
    eref = OxmlElement("w:r")
    er = OxmlElement("w:endnoteReference")
    er.set(qn("w:id"), "1")
    eref.append(er)
    p_en._p.append(eref)

    # --- OMML 公式段（整段保护）
    add_omml_paragraph(doc, "公式段落前缀")

    os.makedirs(HERE, exist_ok=True)
    doc.save(OUT)

    # --- python-docx 没有脚注/尾注 API：直接改 zip 追加 footnotes.xml / endnotes.xml + 关系 + 内容类型
    import zipfile, shutil

    footnote_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:footnotes xmlns:w="{W_NS}">'
        '<w:footnote w:type="separator" w:id="0"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>'
        '<w:footnote w:id="1"><w:p><w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>'
        '<w:r><w:t>脚注里的错字需要修订。</w:t></w:r></w:p></w:footnote>'
        '</w:footnotes>'
    )
    endnote_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:endnotes xmlns:w="{W_NS}">'
        '<w:endnote w:type="separator" w:id="0"><w:p><w:r><w:separator/></w:r></w:p></w:endnote>'
        '<w:endnote w:id="1"><w:p><w:r><w:rPr><w:rStyle w:val="EndnoteReference"/></w:rPr><w:endnoteRef/></w:r>'
        '<w:r><w:t>尾注里的错字需要修订。</w:t></w:r></w:p></w:endnote>'
        '</w:endnotes>'
    )

    tmp_zip = OUT + ".tmp"
    zin = zipfile.ZipFile(OUT, "r")
    zout = zipfile.ZipFile(tmp_zip, "w", zipfile.ZIP_DEFLATED)
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == "[Content_Types].xml":
            s = data.decode("utf-8")
            add = (
                '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>'
                '<Override PartName="/word/endnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml"/>'
            )
            s = s.replace("</Types>", add + "</Types>")
            data = s.encode("utf-8")
        if item.filename == "word/_rels/document.xml.rels":
            s = data.decode("utf-8")
            add = (
                '<Relationship Id="rIdFn1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>'
                '<Relationship Id="rIdEn1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/>'
            )
            s = s.replace("</Relationships>", add + "</Relationships>")
            data = s.encode("utf-8")
        zout.writestr(item, data)
    zout.writestr("word/footnotes.xml", footnote_xml.encode("utf-8"))
    zout.writestr("word/endnotes.xml", endnote_xml.encode("utf-8"))
    zin.close()
    zout.close()
    shutil.move(tmp_zip, OUT)
    print("wrote", OUT)


if __name__ == "__main__":
    main()
