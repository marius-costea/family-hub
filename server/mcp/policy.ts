/**
 * Names that MCP never controls or lists as controllable, whatever an admin approved. One place for the
 * Admin candidate list, the approval endpoint and every tool, so they cannot drift apart.
 * A name filter is defense-in-depth only: neutral names are protected by explicit per-binding safety classification.
 */
const HARD_DENY_WORDS = [
  'alarm(?:s|a|e|ei|ele)?', 'siren(?:s|a|e|ei|ele)?', '(?:un)?lock(?:s|er)?', 'child.?lock', 'blocarea?',
  'incuietoarea?', 'incuietori(?:le|lor)?', 'yal(?:a|e|ei|ele)', 'lacat(?:ul|ului|e|ele)?',
  'garages?', 'garaj(?:ul|ului|e|ele|elor)?', 'gates?', 'poart(?:a|ei)', 'porti(?:i|le|lor|ta|tei)?',
  'doors?', 'us(?:a|i|ii|ile|ilor|ita)', 'valves?', 'valva', '(?:electro)?van(?:a|e|ei|ele)', 'electrovalv(?:a|e|ei)',
  'robinet(?:ul|ului|i|ii|e|ele)?', 'irrigat(?:e|ion|or)?', 'irig(?:at|atie|atii|atia|atiei|ator|are|area)?',
  'sprinklers?', 'pumps?', 'pomp(?:a|e|ei|ele|elor)', 'water.?shut.?off',
  'security', 'securitatea?', 'supraveghere(?:a)?', 'supravegherii', 'microphones?', 'microfon(?:ul|ului|e|ele)?',
  'persons?', 'persoan(?:a|e|ei|ele)', 'presence', 'prezent(?:a|ei)', 'trackers?',
  'location', 'locati(?:e|a|ei|i)', 'access.?control', 'acces(?:ului)?', 'entry',
  // Surveillance. "camera" alone means "room" in Romanian, so only the device phrases are listed.
  '(?:front|back|rear|ip|security).?camera', 'camera.?(?:video|privacy|record(?:ing|er)?|motion|detection|siren)',
  'webcam', 'cctv', '[nd]vr', 'recording', 'privacy', 'motion.?detect(?:ion|or)?', 'doorbell', 'soneri[ae]',
  '(?:video)?interfon(?:ul)?', 'intercom', '(?:front|back)door', 'strike', 'keypad', '(?:dis)?arm(?:ed)?',
  // Hazards.
  'smoke', 'fum', 'gas', 'gaz(?:ul|e)?', 'water.?main',
];
const HARD_DENY_RE = new RegExp(`(?<![a-z])(?:${HARD_DENY_WORDS.join('|')})(?![a-z])`);

/** True when any of the names (entity id, label, friendly name) points at a sensitive device. */
export function hardDeniedName(...names: unknown[]): boolean {
  const text = names
    .filter((n): n is string => typeof n === 'string')
    .join(' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2') // "GarageDoor" is two words
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return HARD_DENY_RE.test(text);
}

/**
 * A binding's safety class is an administrator decision separate from its mutable HA ID/label.
 * Generic relays are unclassified by default; only a physically verified non-critical switch
 * can be opted into MCP control. Safety-critical and unknown equipment can never be approved.
 */
export const MCP_SAFETY_CLASSES = [
  'unclassified', 'lighting', 'verified_safe_switch', 'climate', 'vacuum', 'media_player', 'safety_critical',
] as const;
export type McpSafetyClass = (typeof MCP_SAFETY_CLASSES)[number];

const CONTROL_CLASS_BY_DOMAIN: Record<string, McpSafetyClass> = {
  light: 'lighting',
  switch: 'verified_safe_switch',
  climate: 'climate',
  vacuum: 'vacuum',
  media_player: 'media_player',
};

export function safetyClassAllowsControl(safetyClass: unknown, domain: string): safetyClass is McpSafetyClass {
  return typeof safetyClass === 'string'
    && CONTROL_CLASS_BY_DOMAIN[domain] !== undefined
    && safetyClass === CONTROL_CLASS_BY_DOMAIN[domain];
}

/** HA device-class metadata is more stable than display names and adds a second deny signal. */
const HARD_DENY_DEVICE_CLASSES = new Set([
  'gas', 'water', 'opening', 'garage', 'lock', 'safety', 'smoke', 'moisture',
  'door', 'window', 'valve', 'pump',
]);

export function hardDeniedEntityMetadata(attributes: Record<string, unknown>): boolean {
  const deviceClass = attributes.device_class;
  return typeof deviceClass === 'string' && HARD_DENY_DEVICE_CLASSES.has(deviceClass.toLowerCase());
}
