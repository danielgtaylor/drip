// Rollup/Vite single-entry builds. Refuse ambiguous bundles instead of silently
// selecting the first chunk or stylesheet. Callers supply app-specific assets.
export function singleEntry(output) {
  function only(predicate, name) {
    const matches = output.filter(predicate)
    if (matches.length !== 1) throw Error('Expected one ' + name + ', found ' + matches.length)
    return matches[0]
  }
  const entry = only(a => a.type === 'chunk' && a.isEntry, 'entry script')
  const asset = suffix => String(only(a => a.fileName.endsWith(suffix), suffix).source)
  return { js: entry.code, css: asset('.css'), html: asset('.html') }
}

export const scriptText = source => source.replace(/<\/script/gi, match => '<\\/' + match.slice(2))

export function inlinePage({ html, css, js }, { before = '', portable = false } = {}) {
  const sheet = /<link rel="stylesheet"[^>]*>/g
  const entry = /<script type="module"[^>]*><\/script>/g
  if (html.match(sheet)?.length !== 1 || html.match(entry)?.length !== 1 || !html.includes('</body>'))
    throw Error('Expected one Vite stylesheet and module script')
  const shell = html.replace(sheet, () => '<style>' + css + '</style>')
    .replace(entry, '').replace('</body>', () => before + '<!--ENTRY--></body>')
  const template = portable
    ? '<template id="portable" data-shell="' + Buffer.from(shell).toString('base64') + '"></template>'
    : ''
  return shell.replace('<!--ENTRY-->', () => template + '<script' + (portable ? ' id="entry"' : '') +
    ' type="module">' + scriptText(js) + '</script>')
}
