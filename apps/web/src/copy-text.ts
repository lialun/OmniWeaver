/** Copy from a user action, including ordinary HTTP and dialog surfaces. */
export async function copyText(value: string, anchor?: HTMLElement) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* Try the user-initiated legacy command before offering manual copying. */
  }
  const focused = document.activeElement as HTMLElement | null;
  const input = document.createElement('textarea');
  input.value = value;
  input.readOnly = true;
  input.style.cssText =
    'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  (anchor?.closest('dialog') ?? document.body).append(input);
  input.focus({ preventScroll: true });
  input.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    input.remove();
    focused?.focus({ preventScroll: true });
  }
}
