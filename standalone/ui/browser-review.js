// Generated exclusively by the extension host. Page data is inert text or a validated image.
exports.html = function html(data, ru, nonce) {
  const escape = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const image = data.contentItems[1]?.imageUrl;
  return `<!doctype html><html lang="${ru?'ru':'en'}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
header{position:sticky;top:0;background:var(--vscode-editor-background);padding:12px 0;border-bottom:1px solid var(--vscode-panel-border)}
button{padding:6px 12px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;cursor:pointer}
button:first-of-type{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
pre{white-space:pre-wrap;overflow-wrap:anywhere;unicode-bidi:plaintext}img{max-width:100%}
</style></head><body><header>
<p>${ru?'Проверьте весь результат. Если видны пароли, токены или личные данные, отклоните отправку.':'Review the entire result. Reject if it contains passwords, tokens or private data.'}</p>
<button id="deny">${ru?'Отклонить':'Reject'}</button>
<button id="allow">${ru?'Передать в чат':'Share with chat'}</button></header>
${image?'<img alt="Screenshot" src="'+escape(image)+'">':''}
<pre>${escape(data.contentItems[0].text)}</pre>
<script nonce="${nonce}">const api=acquireVsCodeApi();
document.getElementById('deny').onclick=()=>api.postMessage(false);
document.getElementById('allow').onclick=()=>api.postMessage(true);</script></body></html>`;
};
