const UMLAUT_SPELLINGS = new Map([
  ['ä', 'ae'],
  ['ö', 'oe'],
  ['ü', 'ue'],
  ['ß', 'ss'],
])
const UMLAUTS = /[äöüß]/gu
const COMBINING_MARKS = /\p{M}/gu
const UMLAUT_DIGRAPHS = /([aou])e/gu

export function foldSpelling(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replaceAll(UMLAUTS, (letter) => UMLAUT_SPELLINGS.get(letter) ?? letter)
    .normalize('NFKD')
    .replaceAll(COMBINING_MARKS, '')
}

export function dropUmlautDigraphs(folded: string): string {
  return folded.replaceAll(UMLAUT_DIGRAPHS, '$1')
}
