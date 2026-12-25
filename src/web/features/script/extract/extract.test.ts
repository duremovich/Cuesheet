// Extraction fixtures are generated here: a 3-page PDF (pdf-lib) read through pdfjs-dist's
// Node build, DOCX zips built with JSZip, and plain text.
import JSZip from "jszip";
import { PDFDocument, type PDFFont, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { DOCX_TYPE } from "../../../../shared/attachments";
import { sanitizeScriptText } from "../../../../shared/script";
import { makeAnchor, reanchor } from "../../../../shared/script-anchor";
import {
  extractDocx,
  extractPdf,
  extractPlainText,
  extractScript,
  layoutPdf,
  ScriptExtractError,
  scriptFileKind,
} from ".";
import { isCharacterCue, isHeading, pageLabelOf } from "./classify";
import { decodeXml } from "./docx";
import { chooseLabels, compareLabels, labelRange, labelShape } from "./labels";
import { pdfPageSummaries, readPdfItems } from "./pdf";

const nodePdfjs = () =>
  import("pdfjs-dist/legacy/build/pdf.mjs") as unknown as Promise<typeof import("pdfjs-dist")>;

/** Blocks as "kind: text" for compact assertions. */
const summary = (t: { blocks: { kind: string; text: string; page: number }[] }) =>
  t.blocks.map((b) => `${b.page} ${b.kind}: ${b.text}`);

async function scriptPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const roman = await doc.embedFont(StandardFonts.TimesRoman);
  const italic = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const pages: [string, [number, string, PDFFont?][]][] = [
    [
      "14",
      [
        [260, "ACT ONE"],
        [240, "SCENE 1"],
        [100, "A Chicago speakeasy. Night. The band plays a hot number", italic],
        [100, "while the police gather outside.", italic],
        [0, ""],
        [280, "JOE"],
        [150, "Sweet Sue needs a sax and a bass player"],
        [150, "by Friday."],
        [200, "(beat)", italic],
        [150, "We could always go to Florida."],
      ],
    ],
    [
      "14a",
      [
        [280, "JERRY"],
        [150, "With the girls? Are you out of your mind?"],
        [0, ""],
        [230, "No. 4 – VAMP"],
        [280, "SUGAR"],
        [150, "RUNNIN' WILD, LOST CONTROL, RUNNIN' WILD"],
      ],
    ],
    [
      "15",
      [
        [280, "OSGOOD"],
        [150, "Nobody’s perfect!"],
        [0, ""],
        [100, "Blackout.", italic],
      ],
    ],
  ];
  for (const [label, lines] of pages) {
    const page = doc.addPage([612, 792]);
    page.drawText("SOME LIKE IT HOT — Rehearsal draft", { x: 72, y: 750, size: 9, font: roman });
    page.drawText(label, { x: 530, y: 750, size: 10, font: roman });
    let y = 690;
    for (const [x, text, font] of lines) {
      if (text) page.drawText(text, { x, y, size: 12, font: font ?? roman });
      y -= 14;
    }
  }
  return doc.save();
}

describe("classify helpers", () => {
  it("recognises headings, character names and page labels", () => {
    for (const h of [
      "ACT ONE",
      "Scene 3.",
      "SCENE 12",
      "SCENE 3: THE TRAIN PLATFORM",
      "PROLOGUE",
      "No. 4 - VAMP",
      "#12 FINALE",
    ]) {
      expect(isHeading(h), h).toBe(true);
    }
    // The whole line must read as a heading: no lowercase words after the keyword.
    for (const h of [
      "Actually, no.",
      "Act one more time and I'll scream.",
      "No 2 ways about it, Joe.",
      "Number 9 is my lucky number.",
      "Scene two was a disaster!",
      "#12 Finale",
    ]) {
      expect(isHeading(h), h).toBe(false);
    }
    for (const c of ["JOE", "SWEET SUE", "JERRY (as Daphne)", "OSGOOD (O.S.)", "MRS. FIELDING"]) {
      expect(isCharacterCue(c), c).toBe(true);
    }
    for (const c of [
      "I DO.",
      "Joe",
      "ACT ONE",
      "A",
      "THIS IS A VERY LONG SHOUTED LINE OF DIALOGUE HERE",
    ]) {
      expect(isCharacterCue(c), c).toBe(false);
    }
    expect(pageLabelOf("14")).toBe("14");
    expect(pageLabelOf("- 14a -")).toBe("14a");
    expect(pageLabelOf("Page 7")).toBe("7");
    expect(pageLabelOf("I-3-14")).toBe("I-3-14");
    expect(pageLabelOf("xii")).toBe("xii");
    expect(pageLabelOf("Blackout.")).toBeNull();
  });
});

describe("PDF", () => {
  it("extracts blocks, kinds and printed page labels; drops running headers", async () => {
    const text = await extractPdf(await scriptPdf(), await nodePdfjs());
    expect(text.source).toBe("pdf");
    expect(text.confidence).toBe(1);
    expect(text.pages).toEqual([
      { page: 1, label: "14" },
      { page: 2, label: "14a" },
      { page: 3, label: "15" },
    ]);
    expect(summary(text)).toEqual([
      "1 heading: ACT ONE",
      "1 heading: SCENE 1",
      "1 direction: A Chicago speakeasy. Night. The band plays a hot number while the police gather outside.",
      "1 character: JOE",
      "1 dialogue: Sweet Sue needs a sax and a bass player by Friday.",
      "1 direction: (beat)",
      "1 dialogue: We could always go to Florida.",
      "2 character: JERRY",
      "2 dialogue: With the girls? Are you out of your mind?",
      "2 heading: No. 4 - VAMP",
      "2 character: SUGAR",
      "2 lyric: RUNNIN' WILD, LOST CONTROL, RUNNIN' WILD",
      "3 character: OSGOOD",
      "3 dialogue: Nobody's perfect!",
      "3 direction: Blackout.",
    ]);
    // What the server stores is what was extracted.
    expect(sanitizeScriptText(text)).toEqual({ text });
  });

  it("only the first page-number-looking margin line is the label; later ones stay text", () => {
    const it = (str: string, x: number, y: number) => ({
      str,
      x,
      y,
      w: str.length * 7.2,
      size: 12,
      italic: false,
    });
    const pages = [0, 1, 2].map((p) => {
      const items = [it(`${p + 14}.`, 520, 752)];
      let y = 700;
      for (const s of ["JOE", "How many do we need?", "JERRY", "Then count them."]) {
        items.push(it(s, s === s.toUpperCase() ? 260 : 150, y));
        y -= 14;
      }
      while (y > 80) {
        items.push(it("Filler line of dialogue text here.", 150, y));
        y -= 14;
      }
      // Speech running into the bottom margin: "I" and "3" are dialogue, not labels.
      items.push(it("JERRY", 260, 68));
      items.push(it(p === 1 ? "I" : "3", 150, 54));
      return { width: 612, height: 792, items };
    });
    const t = layoutPdf(pages);
    expect(t.pages.map((p) => p.label)).toEqual(["14", "15", "16"]);
    const tail = t.blocks.filter((b) => b.page === 2).slice(-2);
    expect(tail.map((b) => `${b.kind}: ${b.text}`)).toEqual(["character: JERRY", "dialogue: I"]);
  });

  it("a PDF without a text layer is refused with a reason", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]).drawRectangle({ x: 50, y: 50, width: 200, height: 300 });
    doc.addPage([612, 792]);
    const err = await extractPdf(await doc.save(), await nodePdfjs()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScriptExtractError);
    expect((err as ScriptExtractError).code).toBe("no-text-layer");
    const bad = await extractPdf(new TextEncoder().encode("not a pdf"), await nodePdfjs()).catch(
      (e: unknown) => e,
    );
    expect((bad as ScriptExtractError).code).toBe("unreadable");
  });
});

/**
 * A rehearsal-hall PDF like WG's: each page's top line is "WG <revision date>" on the left
 * and the label on the right, on one baseline; one page lost its "WG", so its date alone
 * reads like a dotted page label ("11.1.26").
 */
async function revisionDatedPdf(
  pages: { date: string; label: string; body: string[] }[],
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const roman = await doc.embedFont(StandardFonts.TimesRoman);
  for (const p of pages) {
    const page = doc.addPage([612, 792]);
    page.drawText(p.date, { x: 72, y: 746, size: 12, font: roman });
    page.drawText(p.label, { x: 540, y: 746, size: 12, font: roman });
    let y = 690;
    for (const line of p.body) {
      page.drawText(line, { x: line === line.toUpperCase() ? 280 : 150, y, size: 12, font: roman });
      y -= 14;
    }
  }
  return doc.save();
}

describe("PDF page labels among other margin numbers", () => {
  it("a revision date beside the label loses to the label that fits the sequence (WG p. 34)", async () => {
    const bytes = await revisionDatedPdf([
      { date: "WG 11.1.26", label: "33", body: ["RAMONA", "I'll call you back."] },
      { date: "11.1.26", label: "34", body: ["DEL", "She never calls back."] },
      { date: "WG 11.9.26", label: "35", body: ["RAMONA", "I heard that."] },
      { date: "WG 11.9.26", label: "35a", body: ["DEL", "You were meant to."] },
    ]);
    const text = await extractPdf(bytes, await nodePdfjs());
    expect(text.pages.map((p) => p.label)).toEqual(["33", "34", "35", "35a"]);
    // The losing date is header matter, not a line of the script.
    expect(text.blocks.map((b) => b.text)).not.toContain("11.1.26");
    expect(summary(text).filter((s) => s.startsWith("2 "))).toEqual([
      "2 character: DEL",
      "2 dialogue: She never calls back.",
    ]);
  });

  it("running-header variants (a note after the date) are dropped like the header; body text isn't", async () => {
    const bytes = await revisionDatedPdf([
      { date: "WG 11.9.26", label: "40", body: ["RAMONA", "Morning."] },
      { date: "WG 10.21.26 (ALH new page)", label: "41", body: ["DEL", "Afternoon."] },
      { date: "WG 11.1.26", label: "42", body: ["RAMONA", "Evening."] },
      { date: "WG 11.6.26 pm", label: "43", body: ["DEL", "Later."] },
      { date: "WG 11.9.26", label: "44", body: ["RAMONA", "Night."] },
      { date: "WG 11.3.26 11am", label: "45", body: ["DEL", "WG 11.3.26 was a Tuesday."] },
      { date: "WG 11.9.26", label: "46", body: ["RAMONA", "Dawn."] },
    ]);
    const text = await extractPdf(bytes, await nodePdfjs());
    expect(text.pages.map((p) => p.label)).toEqual(["40", "41", "42", "43", "44", "45", "46"]);
    expect(text.blocks.filter((b) => b.text.startsWith("WG")).map((b) => b.text)).toEqual([
      "WG 11.3.26 was a Tuesday.",
    ]);
  });

  it("dotted act-scene-page labels still win when they are the labels", () => {
    const it = (str: string, x: number, y: number) => ({
      str,
      x,
      y,
      w: str.length * 7.2,
      size: 12,
      italic: false,
    });
    const labels = ["I-3-14", "I-3-15", "I-3-16", "I-4-1"];
    const pages = labels.map((label, p) => {
      // A draft number on the left of every page (read first: it's leftmost).
      const items = [it("2", 72, 752), it(label, 520, 752)];
      let y = 700;
      for (const s of ["JOE", "How many do we need?", "JERRY", `Then count them, ${p}.`]) {
        items.push(it(s, s === s.toUpperCase() ? 260 : 150, y));
        y -= 14;
      }
      return { width: 612, height: 792, items };
    });
    const t = layoutPdf(pages);
    expect(t.pages.map((p) => p.label)).toEqual(labels);
    expect(t.blocks.map((b) => b.text)).not.toContain("2");
  });

  it("label helpers: natural order, forms, ranges, choosing", () => {
    const sorted = ["140", "139b", "13a", "139", "68-69", "139a", "68", "2", "13"].sort(
      compareLabels,
    );
    expect(sorted).toEqual(["2", "13", "13a", "68", "68-69", "139", "139a", "139b", "140"]);
    expect(compareLabels("13A", "13a")).toBe(0);
    expect(compareLabels("I-3-14", "I-3-15")).toBeLessThan(0);
    expect(compareLabels("I-3-15", "II-1-1")).toBeLessThan(0);
    expect(labelShape("14a")).toBe("#");
    expect(labelShape("11.1.26")).toBe("#.#.#");
    expect(labelShape("I-3-14")).toBe("r-#-#");
    expect(labelRange("68-69")).toEqual([68, 69]);
    expect(labelRange("117-118")).toEqual([117, 118]);
    expect(labelRange("69-68")).toBeNull();
    expect(labelRange("I-3")).toBeNull();
    expect(labelRange("14")).toBeNull();
    // Page 2 has a date first; its neighbours and the document's form pick "34".
    expect(chooseLabels([["33"], ["11.1.26", "34"], ["35"]])).toEqual([0, 1, 0]);
    // A page on its own: the form of the labels it'll sit among decides.
    expect(chooseLabels([["11.12.26", "138"]], "#")).toEqual([1]);
    expect(chooseLabels([[], ["5"]])).toEqual([-1, 0]);
    // A lone number between consecutive labels it can't sit between isn't the label...
    expect(chooseLabels([["14"], ["3"], ["16"], ["17"]])).toEqual([0, -1, 0, 0]);
    expect(chooseLabels([["33"], ["11.1.26"], ["35"]])).toEqual([0, -1, 0]);
    // ...but a page that's merely out of order, or an insert, keeps its own.
    expect(chooseLabels([["14"], ["3"], ["15"]])).toEqual([0, 0, 0]);
    expect(chooseLabels([["14"], ["15a"], ["16"]])).toEqual([0, 0, 0]);
    expect(chooseLabels([["1"], ["2"], ["1"], ["2"]])).toEqual([0, 0, 0, 0]);
  });

  it("pdfPageSummaries: a single replacement page's label and first body line", async () => {
    const bytes = await revisionDatedPdf([
      { date: "WG 11.12.26", label: "138", body: ["RAMONA", "Hello? Yes. No. Goodbye."] },
    ]);
    const pages = await readPdfItems(bytes, await nodePdfjs());
    expect(pdfPageSummaries(pages, "#")).toEqual([
      { label: "138", firstLine: "RAMONA · Hello? Yes. No. Goodbye." },
    ]);
  });
});

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';

function para(
  text: string,
  opts: { style?: string; italic?: boolean; before?: string; mid?: string } = {},
) {
  const pPr = opts.style ? `<w:pPr><w:pStyle w:val="${opts.style}"/></w:pPr>` : "";
  const rPr = opts.italic ? "<w:rPr><w:i/></w:rPr>" : "";
  const run = (t: string) => `<w:r>${rPr}<w:t xml:space="preserve">${t}</w:t></w:r>`;
  const body = opts.mid ? run(text.slice(0, 10)) + opts.mid + run(text.slice(10)) : run(text);
  return `<w:p>${pPr}${opts.before ?? ""}${body}</w:p>`;
}

async function docx(paragraphs: string[], styles = ""): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<?xml version="1.0"?><w:document ${W}><w:body>${paragraphs.join("")}</w:body></w:document>`,
  );
  if (styles)
    zip.file("word/styles.xml", `<?xml version="1.0"?><w:styles ${W}>${styles}</w:styles>`);
  return zip.generateAsync({ type: "uint8array" });
}

const STYLES =
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Char"><w:name w:val="Character"/></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Dlg"><w:name w:val="Dialogue"/></w:style>';

describe("DOCX", () => {
  it("uses paragraph styles, italics and Word's rendered page breaks", async () => {
    const rendered = "<w:r><w:lastRenderedPageBreak/></w:r>";
    const bytes = await docx(
      [
        para("ACT ONE", { style: "Heading1" }),
        para("A speakeasy &amp; a band.", { italic: true }),
        para("JOE", { style: "Char" }),
        para("Sweet Sue needs a sax.", { style: "Dlg" }),
        para("JERRY", { before: rendered }),
        para("Florida? With the girls?"),
        para("OSGOOD"),
        // A page break in the middle of a paragraph splits it across pages.
        para("Nobody’s perfect, not even &lt;you&gt;.", { mid: rendered }),
      ],
      STYLES,
    );
    const text = await extractDocx(bytes);
    expect(text.source).toBe("docx");
    expect(text.warnings).toBeUndefined();
    expect(summary(text)).toEqual([
      "1 heading: ACT ONE",
      "1 direction: A speakeasy & a band.",
      "1 character: JOE",
      "1 dialogue: Sweet Sue needs a sax.",
      "2 character: JERRY",
      "2 dialogue: Florida? With the girls?",
      "2 character: OSGOOD",
      "2 dialogue: Nobody's p",
      "3 other: erfect, not even <you>.",
    ]);
    expect(text.pages.map((p) => p.label)).toEqual(["1", "2", "3"]);
  });

  it("falls back to hard page breaks, then to 40 paragraphs a page with a warning", async () => {
    const hard = '<w:r><w:br w:type="page"/></w:r>';
    const withHard = await extractDocx(
      await docx([para("One."), para("Two.", { before: hard }), para("Three.")]),
    );
    expect(withHard.blocks.map((b) => b.page)).toEqual([1, 2, 2]);
    const none = await extractDocx(
      await docx(Array.from({ length: 45 }, (_, i) => para(`Line ${i + 1}.`))),
    );
    expect(none.blocks.at(-1)?.page).toBe(2);
    expect(none.blocks[39]?.page).toBe(1);
    expect(none.warnings?.[0]).toMatch(/no page breaks/);
    expect(none.confidence).toBeLessThan(0.9);
  });

  it("a page break at the end of a paragraph starts the next page", async () => {
    const end = (t: string) =>
      `<w:p><w:r><w:t>${t}</w:t></w:r><w:r><w:br w:type="page"/></w:r></w:p>`;
    const text = await extractDocx(
      await docx([end("One."), para("Two."), end("Three."), para("Four.")]),
    );
    expect(text.blocks.map((b) => `${b.page} ${b.text}`)).toEqual([
      "1 One.",
      "2 Two.",
      "2 Three.",
      "3 Four.",
    ]);
  });

  it("text boxes (nested paragraphs, with their VML fallback) are left out", async () => {
    const box = (t: string) =>
      `<w:txbxContent><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:txbxContent>`;
    const withBox =
      `<w:p><w:r><w:t xml:space="preserve">Before the box. </w:t></w:r><w:r><mc:AlternateContent>` +
      `<mc:Choice Requires="wps"><w:drawing>${box(`Outer ${box("Inner")} box`)}</w:drawing></mc:Choice>` +
      `<mc:Fallback><w:pict>${box("Fallback copy")}</w:pict></mc:Fallback></mc:AlternateContent></w:r>` +
      `<w:r><w:t>After the box.</w:t></w:r></w:p>`;
    const text = await extractDocx(await docx([withBox, para("JOE"), para("Hello.")]));
    expect(text.blocks.map((b) => b.text)).toEqual([
      "Before the box. After the box.",
      "JOE",
      "Hello.",
    ]);
  });

  it("tracked changes: moved text imports once, at its new place; deleted text doesn't", async () => {
    const run = (text: string, tag = "w:t") => `<w:r><${tag}>${text}</${tag}></w:r>`;
    const text = await extractDocx(
      await docx([
        para("One."),
        // The paragraph mark is tracked too: a self-closing w:moveFrom / w:del in its rPr.
        '<w:p><w:pPr><w:rPr><w:moveFrom w:id="1" w:author="A"/></w:rPr></w:pPr>' +
          '<w:moveFromRangeStart w:id="2" w:name="move1"/>' +
          `<w:moveFrom w:id="3" w:author="A">${run("Moved line.")}</w:moveFrom>` +
          '<w:moveFromRangeEnd w:id="2"/></w:p>',
        `<w:p>${run("Two")}<w:del w:id="4" w:author="A"><w:r><w:br w:type="page"/><w:lastRenderedPageBreak/><w:delText>, cut</w:delText></w:r></w:del>${run(".")}</w:p>`,
        `<w:p><w:moveTo w:id="5" w:author="A">${run("Moved line.")}</w:moveTo></w:p>`,
        `<w:p><w:ins w:id="6" w:author="A">${run("Added.")}</w:ins></w:p>`,
      ]),
    );
    expect(text.blocks.map((b) => `${b.page} ${b.text}`)).toEqual([
      "1 One.",
      "1 Two",
      "2 .",
      "2 Moved line.",
      "2 Added.",
    ]);
  });

  it("decodes XML entities and rejects non-DOCX files", async () => {
    expect(decodeXml("&amp;&lt;&#8217;&#x2014;&quot;")).toBe('&<’—"');
    const err = await extractDocx(new TextEncoder().encode("nope")).catch((e: unknown) => e);
    expect((err as ScriptExtractError).code).toBe("unreadable");
  });
});

describe("text", () => {
  it("sung caps lines aren't character names; dialogue that starts like a heading isn't one", () => {
    const t = extractPlainText(
      "SUGAR\nI'M RUNNIN' WILD\nLOST CONTROL\n\nOH SUGAR\n\nBOOP-BOOP-BE-DOOP\n\nJOE\nAct one more time and I'll scream.\n",
    );
    expect(t.blocks.map((b) => `${b.kind}: ${b.text}`)).toEqual([
      "character: SUGAR",
      "lyric: I'M RUNNIN' WILD LOST CONTROL",
      "lyric: OH SUGAR",
      "lyric: BOOP-BOOP-BE-DOOP",
      "character: JOE",
      "dialogue: Act one more time and I'll scream.",
    ]);
  });

  it("paragraphs, character names, page markers", () => {
    const text = extractPlainText(
      [
        "--- page 1 ---",
        "ACT ONE",
        "",
        "JOE",
        "Sweet Sue needs a sax",
        "and a bass player.",
        "",
        "(He exits.)",
        "--- page 2a ---",
        "JERRY",
        "Florida?",
        "\f",
        "Blackout.",
      ].join("\n"),
    );
    expect(summary(text)).toEqual([
      "1 heading: ACT ONE",
      "1 character: JOE",
      "1 dialogue: Sweet Sue needs a sax and a bass player.",
      "1 direction: (He exits.)",
      "2 character: JERRY",
      "2 dialogue: Florida?",
      "3 other: Blackout.",
    ]);
    expect(text.pages).toEqual([
      { page: 1, label: "1" },
      { page: 2, label: "2a" },
      { page: 3, label: "3", printed: false },
    ]);
    expect(text.confidence).toBe(1);
  });

  it("markdown headings and italics; no markers → pages by count, with a warning", () => {
    const md = extractPlainText("# Act One\n\n*The lights rise.*\n\nJOE\nHello.", {
      markdown: true,
    });
    expect(summary(md)).toEqual([
      "1 heading: Act One",
      "1 direction: The lights rise.",
      "1 character: JOE",
      "1 dialogue: Hello.",
    ]);
    const long = extractPlainText(Array.from({ length: 81 }, (_, i) => `Line ${i}.`).join("\n\n"));
    expect(long.blocks.at(-1)?.page).toBe(3);
    expect(long.warnings?.[0]).toMatch(/No page markers/);
  });
});

describe("extractScript", () => {
  it("dispatches by type and extension", async () => {
    expect(scriptFileKind({ name: "a.PDF", type: "" })).toBe("pdf");
    expect(scriptFileKind({ name: "a", type: DOCX_TYPE })).toBe("docx");
    expect(scriptFileKind({ name: "a.md", type: "" })).toBe("md");
    expect(scriptFileKind({ name: "a.rtf", type: "application/rtf" })).toBeNull();
    const txt = await extractScript(new File(["JOE\nHi."], "s.txt", { type: "text/plain" }));
    expect(txt.blocks).toHaveLength(2);
    const pdf = await extractScript(
      new File([(await scriptPdf()).slice().buffer as ArrayBuffer], "s.pdf"),
      { pdfjs: nodePdfjs },
    );
    expect(pdf.pages[1]?.label).toBe("14a");
    const err = await extractScript(new File(["x"], "s.rtf")).catch((e: unknown) => e);
    expect((err as ScriptExtractError).code).toBe("unsupported");
  });

  it("re-anchors across two extracted versions", () => {
    const florida = "JERRY\nFlorida? Are you out of your mind, Joe? Out of your mind";
    const v1 = extractPlainText(`JOE\nSweet Sue needs a sax.\n\n${florida}.\n\nBlackout.`);
    const v2 = extractPlainText(
      `--- page 1 ---\nPROLOGUE\n\nJOE\nSweet Sue needs a sax.\n\n${florida} entirely.\n\nBlackout.`,
    );
    const sue = makeAnchor(v1, 1, 0, "Sweet Sue needs a sax.".length);
    const [r] = reanchor(v1, v2, [{ cueId: "q", anchor: sue }]);
    expect(r?.state).toBe("matched");
    expect(r?.to?.block).toBe(2);
  });
});
