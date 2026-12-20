const ERROR_COPY = {
  400: { title: 'Something went wrong', message: 'The request could not be understood. Please check and try again.', eyebrow: 'BAD REQUEST' },
  401: { title: 'Sign in required', message: 'Please sign in to continue to your Repute Tech workspace.', eyebrow: 'UNAUTHENTICATED' },
  403: { title: 'Access restricted', message: 'You do not have permission to view this page. If you think this is a mistake, contact your workspace owner.', eyebrow: 'ACCESS DENIED' },
  404: { title: 'Page not found', message: 'The page you are looking for may have moved, or it may no longer be available.', eyebrow: 'NOT FOUND' },
  429: { title: 'Too many attempts', message: 'Please wait a little before trying again.', eyebrow: 'SLOW DOWN' },
  500: { title: 'We hit an unexpected issue', message: 'Something went wrong on our side. Your workspace data has not been changed by this error page. Please try again in a moment.', eyebrow: 'SERVER ERROR' },
  503: { title: 'Temporarily unavailable', message: 'This service is temporarily unavailable. Please try again shortly.', eyebrow: 'SERVICE UNAVAILABLE' }
};

export function renderErrorPage(statusCode = 404) {
  const status = Number.isInteger(Number(statusCode)) && ERROR_COPY[Number(statusCode)] ? Number(statusCode) : 500;
  const copy = ERROR_COPY[status];
  const safeTitle = copy.title;
  const safeMessage = copy.message;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="theme-color" content="#f7f8fc">
<title>${status} · ${safeTitle} | reputetechs.in</title>
<style>
:root{color-scheme:light;--ink:#172033;--muted:#697386;--line:#e7eaf2;--purple:#6254d9;--purple-dark:#493bb8;--surface:#fff}
*{box-sizing:border-box}
html,body{min-height:100%;margin:0}
body{min-height:100vh;display:grid;place-items:center;padding:28px 18px;background:radial-gradient(ellipse at 12% 8%,#eeecff 0,transparent 34%),radial-gradient(ellipse at 92% 92%,#e9f1ff 0,transparent 36%),#f7f8fc;color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
.error-shell{width:min(100%,650px);text-align:center}
.brand{display:inline-flex;align-items:center;gap:10px;margin-bottom:28px;color:#20243a;font-size:18px;font-weight:850;letter-spacing:-.45px;text-decoration:none}
.brand-mark{display:grid;place-items:center;width:38px;height:38px;border-radius:12px;background:linear-gradient(145deg,#5145c7,#8a63e8);box-shadow:0 7px 18px #6254d933;color:#fff}
.brand-mark svg{width:22px;height:22px}
.brand span:last-child{color:var(--purple)}
.error-card{position:relative;overflow:hidden;padding:clamp(28px,6vw,54px);border:1px solid #e4e7f0;border-radius:26px;background:rgba(255,255,255,.94);box-shadow:0 24px 70px rgba(28,35,72,.09)}
.error-card:before{position:absolute;inset:0 0 auto;height:4px;background:linear-gradient(90deg,#5145c7,#8b5cf6,#69a4ee);content:""}
.error-art{position:relative;display:grid;place-items:center;width:104px;height:104px;margin:0 auto 23px;border:1px solid #e6e2ff;border-radius:30px;background:linear-gradient(145deg,#f2f0ff,#edf4ff);color:var(--purple)}
.error-art:before,.error-art:after{position:absolute;border:1px solid #dcd7ff;border-radius:50%;content:""}
.error-art:before{inset:-10px;opacity:.55}.error-art:after{inset:-20px;opacity:.28}
.error-art svg{width:48px;height:48px}
.eyebrow{margin:0 0 10px;color:var(--purple);font-size:10px;font-weight:850;letter-spacing:.18em}
h1{margin:0;color:#182039;font-size:clamp(27px,5vw,38px);line-height:1.15;letter-spacing:-1.15px}
.message{max-width:465px;margin:14px auto 0;color:var(--muted);font-size:14px;line-height:1.75}
.status{display:inline-block;margin-top:20px;padding:7px 11px;border:1px solid #e6e8f0;border-radius:999px;background:#fafbff;color:#7a8293;font-size:10px;font-weight:800;letter-spacing:.08em}
.actions{display:flex;justify-content:center;gap:10px;flex-wrap:wrap;margin-top:28px}
.button{display:inline-flex;min-height:45px;align-items:center;justify-content:center;padding:0 19px;border:1px solid transparent;border-radius:11px;font:inherit;font-size:12px;font-weight:800;text-decoration:none;cursor:pointer;transition:transform .18s ease,box-shadow .18s ease,background .18s ease}
.button:hover{transform:translateY(-1px)}
.primary{background:linear-gradient(105deg,#5548c8,#7662df);box-shadow:0 8px 18px #6254d933;color:#fff}
.primary:hover{background:linear-gradient(105deg,#493bb8,#6854d0)}
.secondary{border-color:#e3e6ef;background:#fff;color:#394258}
.secondary:hover{background:#f8f9fd}
.footer{margin:19px 0 0;color:#9299a8;font-size:11px}
@media(max-width:480px){body{padding:18px 13px}.brand{margin-bottom:20px}.error-card{border-radius:20px}.actions{flex-direction:column}.button{width:100%}}
@media(prefers-reduced-motion:reduce){.button{transition:none}.button:hover{transform:none}}
</style>
</head>
<body>
<main class="error-shell">
<a class="brand" href="/" aria-label="reputetechs.in home"><span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M5 17.5 12 4l7 13.5H5Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M9 13h6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></span><span>repute</span><span>techs.in</span></a>
<section class="error-card" aria-labelledby="error-title">
<div class="error-art" aria-hidden="true"><svg viewBox="0 0 48 48" fill="none"><path d="M17 18a7 7 0 0 1 14 0c0 5-7 6-7 11" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/><circle cx="24" cy="36" r="1.8" fill="currentColor"/><path d="M24 3.5 27 6l4-.4 1.7 3.7 3.7 1.7-.4 4 2.5 3-2.5 3 .4 4-3.7 1.7-1.7 3.7-4-.4-3 2.5-3-2.5-4 .4-1.7-3.7-3.7-1.7.4-4-2.5-3 2.5-3-.4-4 3.7-1.7 1.7-3.7 4 .4 3-2.5Z" stroke="currentColor" stroke-width="1.2" opacity=".18"/></svg></div>
<p class="eyebrow">${copy.eyebrow}</p>
<h1 id="error-title">${safeTitle}</h1>
<p class="message">${safeMessage}</p>
<span class="status">ERROR ${status}</span>
<div class="actions"><a class="button primary" href="/">Return to Home</a><button class="button secondary" type="button" id="go-back">Go Back</button></div>
</section>
<p class="footer">reputetechs.in · Business reputation, made simpler.</p>
</main>
<script>document.getElementById('go-back').addEventListener('click',function(){if(window.history.length>1)window.history.back();else window.location.assign('/')});</script>
</body>
</html>`;
}
