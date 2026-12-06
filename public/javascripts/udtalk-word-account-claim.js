(() => {
  const form = document.getElementById('claim-form');
  if (!form) return;
  const screenshot = document.getElementById('screenshot');
  const preview = document.getElementById('screenshot-preview');
  const submit = document.getElementById('submit-button');
  const status = document.getElementById('submit-status');
  const originalLabel = submit.textContent;
  let imageURL;
  screenshot.addEventListener('change', () => {
    if (imageURL) URL.revokeObjectURL(imageURL);
    preview.hidden = true;
    preview.removeAttribute('src');
    const file = screenshot.files[0];
    screenshot.setCustomValidity(file && file.size > 5 * 1024 * 1024 ? form.dataset.imageSize : '');
    if (file && screenshot.validity.valid) {
      imageURL = URL.createObjectURL(file);
      preview.src = imageURL;
      preview.hidden = false;
    }
  });
  form.addEventListener('submit', event => {
    if (!form.reportValidity()) {
      event.preventDefault();
      return;
    }
    submit.disabled = true;
    submit.textContent = form.dataset.submitting;
    status.textContent = form.dataset.submitting;
  });
  window.addEventListener('pageshow', () => {
    submit.disabled = false;
    submit.textContent = originalLabel;
    status.textContent = '';
  });
  document.getElementById('server-error')?.focus();
})();
