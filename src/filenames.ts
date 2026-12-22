export function projectStem(name: string) {
  return name.trim().replace(/(?:\.drip)+$/i, '').trim()
}

export function fileKey(input: string) {
  return projectStem(input).normalize().toLowerCase()
}

export function copyNameError(input: string, original = '', used?: ReadonlySet<string>) {
  const name = projectStem(input)
  if (!name || /^[.]+$|[\\/:*?"<>|\x00-\x1f]/.test(name)) return 'Enter a filename without special characters.'
  if (fileKey(input) === fileKey(original)) return 'That’s the original filename. Choose a different name for the copy.'
  if (used?.has(fileKey(input))) return 'You already saved a copy with this name. Choose a new one.'
}

export function suggestedCopy(title: string, original?: string, used?: ReadonlySet<string>) {
  const stem = projectStem(title).replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').slice(0, 64) || 'Untitled'
  const copy = stem + ' copy'
  let name = copy
  for (let i = 2; copyNameError(name, original, used); i++) name = copy + ' ' + i
  return name
}
