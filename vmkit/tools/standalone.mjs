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

// After an HTML comment opener, a script start tag makes the parser skip the
// real end tag and swallow the rest of the page. A comment closer ends this.
export function scriptText(source) {
  for (const part of source.split('<!--').slice(1)) {
    if (/<script[\s/>]/i.test(part.split('-->', 1)[0]))
      throw Error('Script contains <!-- followed by <script, which would break the inline page')
  }
  return source.replace(/<\/script/gi, match => '<\\/' + match.slice(2))
}

export function inlinePage({ html, css, js }, { before = '', portable = false } = {}) {
  const sheet = /<link rel="stylesheet"[^>]*>/g
  const entry = /<script type="module"[^>]*><\/script>/g
  if (html.match(sheet)?.length !== 1 || html.match(entry)?.length !== 1 || !html.includes('</body>'))
    throw Error('Expected one Vite stylesheet and module script')
  const markup = /<\/(?:style|body)/i.exec(css)
  if (markup) throw Error('Stylesheet contains ' + markup[0] + ', which would break the inline page')
  const shell = html.replace(sheet, () => '<style>' + css + '</style>')
    .replace(entry, '').replace('</body>', () => before + '<!--ENTRY--></body>')
  if (shell.split('<!--ENTRY-->').length !== 2) throw Error('Page already contains <!--ENTRY-->')
  const template = portable
    ? '<template id="portable" data-shell="' + Buffer.from(shell).toString('base64') + '"></template>'
    : ''
  return shell.replace('<!--ENTRY-->', () => template + '<script' + (portable ? ' id="entry"' : '') +
    ' type="module">' + scriptText(js) + '</script>')
}
