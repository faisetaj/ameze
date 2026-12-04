// Rate limit for this site's server endpoints. Netlify enforces the limit at its edge before
// the request reaches a function; this file only declares the rule.
// Installed by the site-security skill.

export default async () => {};   // returning nothing lets the request continue

export const config = {
  path: "/.netlify/functions/*",
  rateLimit: {
    windowLimit: 120,              // requests allowed per minute, per visitor IP
    windowSize: 60,
    aggregateBy: ["ip", "domain"],
  },
};
