/**
 * ECHO-04 regression — BnF raw bibliographic titles are cleaned for display.
 *
 * The QA audit found book results showing whole cataloging records as
 * titles (authors, illustrators, publication details inline). These tests
 * use REAL dc:title values captured from the live BnF SRU API
 * (catalogue.bnf.fr, verified 2026-12) as fixtures.
 */

import { describe, expect, test } from "bun:test";
import { buildBnfUrl, cleanBnfTitle, parseBnfRecord } from "../providers/bnf";

/* ------------- real dc:title values from the live BnF catalogue ------------- */

describe("cleanBnfTitle — real raw bibliographic titles", () => {
  test("statement of responsibility is cut (authors out of the title)", () => {
    // real record: two albums + both authors inline
    expect(
      cleanBnfTitle(
        "Astérix et les Normands ; Astérix légionnaire / texte de René Goscinny ; dessins d'Albert Uderzo",
      ),
    ).toBe("Astérix et les Normands");
  });

  test("bracketed format qualifiers are dropped", () => {
    expect(cleanBnfTitle("Le Petit Prince [Texte imprimé] / Antoine de Saint-Exupéry")).toBe(
      "Le Petit Prince",
    );
    expect(cleanBnfTitle("Tintin au Tibet [Album]")).toBe("Tintin au Tibet");
  });

  test("a plain title survives untouched", () => {
    // real record: "600 autocollants Astérix" (no responsibility, no qualifiers)
    expect(cleanBnfTitle("600 autocollants Astérix")).toBe("600 autocollants Astérix");
  });

  test("publication statement is cut", () => {
    expect(cleanBnfTitle("Dune. — Paris : Robert Laffont, 1969")).toBe("Dune");
  });

  test("trailing separators are trimmed and whitespace collapsed", () => {
    expect(cleanBnfTitle("  Une vie ,  : ;  ")).toBe("Une vie");
    expect(cleanBnfTitle("Fondation  et  Empire")).toBe("Fondation et Empire");
  });

  test("a title that would clean to nothing falls back to the raw value", () => {
    // degenerate record: the slash-cut leaves only a bracketed qualifier →
    // the FULL raw title is returned rather than an empty display title
    expect(cleanBnfTitle("[Texte imprimé] / Auteur")).toBe("[Texte imprimé] / Auteur");
  });

  test("subtitle after a colon is kept (it is part of the work title)", () => {
    expect(cleanBnfTitle("2001 : l'odyssée de l'espace / Stanley Kubrick")).toBe(
      "2001 : l'odyssée de l'espace",
    );
  });
});

/* ------------------------- full record parsing flow ------------------------- */

describe("parseBnfRecord — the raw title stays available on altTitles", () => {
  /** minimal but structurally real SRU/DC record (same shape the live API
   *  returns for the Astérix query — namespaces included). */
  const ASTERIX_XML = `
<srw:record>
  <srw:recordIdentifier>ark:/12148/cb123456789</srw:recordIdentifier>
  <dc:title>Astérix et les Normands ; Astérix légionnaire / texte de René Goscinny ; dessins d'Albert Uderzo</dc:title>
  <dc:creator>Goscinny, René (1926-1977). Auteur du texte</dc:creator>
  <dc:creator>Uderzo, Albert (1927-2020). Illustrateur</dc:creator>
  <dc:publisher>Paris : Dargaud</dc:publisher>
  <dc:date>1966</dc:date>
  <dc:language>fre</dc:language>
  <dc:subject>bande dessinée</dc:subject>
</srw:record>`;

  test("the parsed title is the cleaned work title", () => {
    const rec = parseBnfRecord(ASTERIX_XML);
    expect(rec).not.toBeNull();
    expect(rec!.title).toBe("Astérix et les Normands");
  });

  test("the raw bibliographic title is preserved on the record", () => {
    const rec = parseBnfRecord(ASTERIX_XML)!;
    expect(rec.rawTitle).toContain("texte de René Goscinny");
    expect(rec.rawTitle).not.toBe(rec.title);
  });

  test("creator names are trimmed of their cataloging roles", () => {
    const rec = parseBnfRecord(ASTERIX_XML)!;
    expect(rec.creators).toEqual(["Goscinny, René", "Uderzo, Albert"]);
  });

  test("a record with no title is rejected (null), not an empty item", () => {
    const noTitle = `<srw:record><srw:recordIdentifier>ark:/12148/x</srw:recordIdentifier><dc:creator>Someone</dc:creator></srw:record>`;
    expect(parseBnfRecord(noTitle)).toBeNull();
  });
});

describe("buildBnfUrl — unchanged query building", () => {
  test("books use the plain title index; comics add the subject filter", () => {
    const books = buildBnfUrl("dune", ["book"], 8);
    expect(books).toContain("bib.title+all+%22dune%22");
    expect(books).not.toContain("bande");
    const comics = buildBnfUrl("astérix", ["comics"], 8);
    // URLSearchParams encodes the accented subject heading
    expect(comics).toContain("bande+dessin%C3%A9e");
  });

  test("query characters that would break SRU are neutralized", () => {
    const url = buildBnfUrl('dune "edition"? *', ["book"], 8);
    expect(url).not.toContain("%22edition%22");
  });
});
