// Resolve the backend URL at runtime so the same build works from both the
// raw IP (http://123.231.60.24:1604 -> :1605) and the Cloudflare domains
// (https://<name>.fiti.work -> https://api-<name>.fiti.work). Calling the
// http IP from an https domain page would be blocked as mixed content.
const FALLBACK = process.env.REACT_APP_API_URL || 'http://123.231.60.24:1605';

function resolveApiBase() {
  if (typeof window === 'undefined') return FALLBACK;
  const { hostname } = window.location;
  if (hostname.endsWith('.fiti.work') && !hostname.startsWith('api-')) {
    return `https://api-${hostname}`;
  }
  return FALLBACK;
}

const API_BASE = resolveApiBase();

export default API_BASE;
