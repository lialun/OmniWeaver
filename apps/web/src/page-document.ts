import DOMPurify from 'dompurify';
import { activeLanguage } from './i18n';

// The caller embeds the sanitized document in a sandboxed frame.
export function pageDocument(
  name: string,
  page: { html: string; css: string },
  readOnly = false,
) {
  const doc = document.implementation.createHTMLDocument(name);
  doc.documentElement.lang = activeLanguage() === 'en' ? 'en' : 'zh-CN';
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content =
    "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'";
  doc.head.prepend(policy);
  const viewport = doc.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width, initial-scale=1';
  const style = doc.createElement('style');
  style.textContent =
    `:root{color:var(--topic-text,#202d32);background:var(--topic-surface,#fff);color-scheme:var(--topic-color-scheme,light);font-family:system-ui,sans-serif}body{margin:0}*{box-sizing:border-box}img{max-width:100%}button,input{font:inherit}` +
    page.css.replace(/</g, '\\3c ');
  doc.head.append(viewport, style);
  doc.body.innerHTML = DOMPurify.sanitize(page.html, {
    FORBID_TAGS: [
      'script',
      'iframe',
      'object',
      'embed',
      'form',
      'link',
      'meta',
      'base',
      'style',
      ...(readOnly
        ? [
            'a',
            'input',
            'textarea',
            'button',
            'select',
            'video',
            'audio',
            'svg',
            'img',
            'template',
          ]
        : []),
    ],
    FORBID_ATTR: ['srcdoc', 'autofocus'],
  });
  return doc;
}
