export function normalizeForFind(value: string): string {
  // Lowercasing ΚΟΣ gives final ς where ΚΟΣΜΟΣ has medial σ. Folding ς to σ
  // preserves the UTF-16 lengths used to map matches back to the document.
  return value.toLowerCase().replace(/\u03c2/g, "\u03c3");
}
