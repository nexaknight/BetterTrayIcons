import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {warnOnce} from './logging.js';
import {fileExists, readFileBytes, readFileBytesCapped, probePaths} from './asyncIo.js';
import {usesAccent} from './accentColor.js';
import {colorKeyFor} from './colorVariant.js';

// symbolic is the freedesktop convention, panel the Ubuntu/ayatana one.
const MONO_ICON_SUFFIXES = Object.freeze(['-symbolic', '-panel']);
const MONO_VARIANT_PATTERN = MONO_ICON_SUFFIXES.map(s => s.slice(1)).join('|');

const MONO_ICON_NAME_RE = new RegExp(`[-_](${MONO_VARIANT_PATTERN}|mono)$`, 'i');

// Fallback-asset names like steam_tray_mono come from apps without theme
// integration, stripping them reveals a base name a theme can cover.
export const MONO_ASSET_SUFFIX_RE = /([-_]tray)?[-_]mono$/i;

const ICON_CACHE_SUBDIR = 'bettertrayicons/icons';

// Far above any real icon file, far below what hurts the shell.
export const ICON_FILE_MAX_BYTES = 4 * 1024 * 1024;

// The config syncs between machines, so an emoji is kept as its codepoints
// and every host draws it with its own font.
export const EMOJI_ICON_PREFIX = 'emoji:';
const EMOJI_VALUE_RE = /^emoji:([0-9a-f]{1,6}(?:-[0-9a-f]{1,6}){0,9})$/;
const MAX_CODEPOINT = 0x10ffff;
const SURROGATE_FIRST = 0xd800;
const SURROGATE_LAST = 0xdfff;

const ICON_FILE_EXTENSIONS = Object.freeze(['.png', '.svg', '.xpm', '.ico']);

// Deep enough for <path>/hicolor/22x22/apps/foo.png
const ICON_THEME_TREE_MAX_DEPTH = 4;

// An app's own icon folder stays far below this. A path into a shared tree
// like /usr/share/icons runs dry here instead of listing every installed
// theme on each icon change.
const ICON_THEME_TREE_MAX_ENTRIES = 2000;

// A snap carries its revision ahead of the theme tree, so the size is the last
// size-shaped segment, not the first. The lookahead keeps the trailing slash so
// /123/16x16/ yields both, and scaled dirs (16x16@2x) have to match too.
const ICON_THEME_SIZE_RE = /\/(\d+)(?:x\d+)?(?:@\d+x?)?(?=\/)/g;

// An SVG scales to any size, so it ranks below an exact raster match at 0 and
// above an off-by-one. Without a target size every candidate ties.
const SVG_SIZE_SCORE = 0.5;
const NO_TARGET_SIZE_SCORE = 1;

const BUNDLED_ICON_PREFIX = 'bti-';
const BUNDLED_ICON_DIR = Gio.File.new_for_uri(import.meta.url)
    .resolve_relative_path('../../../assets/icons/hicolor/scalable/actions');

// Below this HSV saturation a declared color counts as neutral and follows the
// tint, brand colors sit well above the line.
const TINT_SAT_THRESHOLD = 0.25;

// `color` is in here because it is what currentColor resolves to, and the KDE
// convention keeps every chromatic value there.
const DECLARED_COLOR_RE = /(?:fill|stroke|stop-color|color)\s*[:=]\s*["']?\s*(#[0-9a-f]{3,8}|rgba?\([^)]*\))/gi;

// KDE paints an ordinary icon part with the text class and keeps the semantic
// ones (PositiveText, NegativeText) for status, so only the text one may take
// the tint. Papirus files a brand color under it, so it comes first.
const COLOR_SCHEME_PREFIX = 'ColorScheme-';
const COLOR_SCHEME_TEXT_CLASS = `${COLOR_SCHEME_PREFIX}Text`;
const COLOR_SCHEME_TEXT_RE = new RegExp(
    `\\.${COLOR_SCHEME_TEXT_CLASS}\\s*\\{[^}]*?color\\s*:\\s*(#[0-9a-f]{3,8}|rgba?\\([^)]*\\))`, 'i');

// GtkSvg drops a rule it cannot parse and it has no attribute selectors, so
// the elements those rules used to reach carry a marker class instead.
const TINT_FILL_CLASS = 'bti-tint-fill';
const TINT_INHERIT_CLASS = 'bti-tint-inherit';
const TINT_NO_FILL_CLASS = 'bti-tint-no-fill';
const TINT_STROKE_CLASS = 'bti-tint-stroke';

// Both toolkits classify by file name alone (st-icon-theme.c
// icon_uri_is_symbolic), so a mono icon under a plain name renders black.
// Matching none of the three leaves grayscale logos with their own paint.
const MONO_NAME_RE = new RegExp(`-(${MONO_VARIANT_PATTERN})\\.svg$`, 'i');
const MONO_DIR_RE = new RegExp(`/(${MONO_VARIANT_PATTERN})/`);
const MONO_CLASS_RE = new RegExp(
    `currentColor|${COLOR_SCHEME_PREFIX}|class\\s*=\\s*["'](?:fg|foreground|success|warning|error)`, 'i');

const DEFAULT_TINT_COLOR = '#ffffff';

const TINT_CACHE_MAX = 128;
const _tintCache = new Map();

// Comments, CDATA and processing instructions are matched so a `<` inside one
// never reads as a tag, and quoted values keep a `>` from ending the tag.
const SVG_NODE_RE =
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^<>[]|\[[\s\S]*?\])*>|<(\/?)([A-Za-z_][^\s/>]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

const SVG_ATTR_RE = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const STYLE_PAINT_RE = /(?:^|;)\s*(fill|stroke)\s*:\s*([^;]*?)\s*(?:!important\s*)?(?=;|$)/gi;

const CLASS_ATTR_RE = /(?<![\w.:-])class\s*=\s*(["'])([^"']*)\1/;

let _cacheDirPath = null;

// Prefetched so no widget build stats. Theme lookups ride in the same map
// under themeProbeKey, false in there means probed and missed.
export async function probeIconPaths(configs, cancellable = null) {
    const paths = new Set();
    const themed = new Map();
    for (const config of configs) {
        for (const p of [config.custom_icon, config.cached_icon_path]) {
            if (typeof p === 'string' && p.startsWith('/'))
                paths.add(p);
        }
        const key = themeProbeKey(config);
        if (key && !themed.has(key))
            themed.set(key, config);
    }

    const map = await probePaths(paths, cancellable);
    await Promise.all([...themed].map(async ([key, config]) => {
        const hit = await findIconInThemeAsync(
            config.detected_icon, config.icon_theme_path, {cancellable});
        map.set(key, hit ?? false);
    }));
    return map;
}

export function themeProbeKey(config) {
    const name = config.detected_icon;
    if (config.custom_icon || !name || name.startsWith('/') || !config.icon_theme_path)
        return null;
    return `${config.icon_theme_path}\0${name}`;
}

export function resolveIcon(config, hasThemeIcon = null, cachedPathExists = null, themeHit = null) {
    if (config.custom_icon) {
        if (config.custom_icon.startsWith('/'))
            return {type: 'file', value: config.custom_icon};
        if (config.custom_icon.startsWith(EMOJI_ICON_PREFIX))
            return {type: 'emoji', value: config.custom_icon};

        return {type: 'name', value: config.custom_icon};
    }

    const iconName = config.detected_icon;
    const isThemed = !!iconName && !iconName.startsWith('/') && !!hasThemeIcon?.(iconName);
    const isThemedMonoAsset = isThemed && MONO_ASSET_SUFFIX_RE.test(iconName);

    // Same order as the tray, the app's own theme dir beats the system theme
    // unless a -mono asset name lets the system theme supply the base. The
    // cached snapshot of that file is a .png, which the tint would skip.
    if (themeHit && !isThemedMonoAsset)
        return {type: 'file', value: themeHit};

    // A resolvable name beats any cached copy. The theme recolors it for light
    // and dark and renders it at the exact size, a snapshot does neither.
    if (isThemed)
        return {type: 'name', value: iconName};

    if (config.cached_icon_path) {
        const exists = cachedPathExists ??
            Gio.File.new_for_path(config.cached_icon_path).query_exists(null);
        if (exists)
            return {type: 'file', value: config.cached_icon_path};
    }

    if (!iconName)
        return {type: 'name', value: 'image-missing'};

    if (iconName.startsWith('/'))
        return {type: 'file', value: iconName};

    return {type: 'name', value: iconName};
}

export function isEmojiIcon(value) {
    return typeof value === 'string' && value.startsWith(EMOJI_ICON_PREFIX);
}

// A synced or hand-edited value can carry anything, so a malformed one reads
// as no emoji rather than a broken string.
export function emojiText(value) {
    const match = typeof value === 'string' ? value.match(EMOJI_VALUE_RE) : null;
    if (!match)
        return null;
    const codepoints = match[1].split('-').map(hex => parseInt(hex, 16));
    const isInvalid = codepoint => codepoint > MAX_CODEPOINT ||
        (codepoint >= SURROGATE_FIRST && codepoint <= SURROGATE_LAST);
    return codepoints.some(isInvalid) ? null : String.fromCodePoint(...codepoints);
}

export async function findIconInThemeAsync(iconName, themePath, {targetSize = 0, cancellable = null} = {}) {
    const {wanted, paths} = _candidatePaths(iconName, themePath);
    const found = await Promise.all(paths.map(p => fileExists(p, cancellable)));
    const first = found.indexOf(true);
    if (first !== -1)
        return paths[first];

    return _findIconInThemeTree(Gio.File.new_for_path(themePath), wanted, targetSize, cancellable);
}

function _candidatePaths(iconName, themePath) {
    const candidates = [iconName, ...ICON_FILE_EXTENSIONS.map(ext => `${iconName}${ext}`)];
    const cleanPath = themePath.endsWith('/') ? themePath : `${themePath}/`;
    return {wanted: new Set(candidates), paths: candidates.map(candidate => `${cleanPath}${candidate}`)};
}

async function _findIconInThemeTree(dir, wanted, targetSize, cancellable) {
    const matches = await _iconsInLevel([dir], wanted,
        {entriesLeft: ICON_THEME_TREE_MAX_ENTRIES, levelsLeft: ICON_THEME_TREE_MAX_DEPTH}, cancellable);

    let best = null;
    let bestScore = Infinity;
    for (const path of matches) {
        const score = _sizeDistance(path, targetSize);
        // A tree whose paths carry no size segment scores every file
        // Infinity, and Infinity < Infinity would keep none of them.
        if (best === null || score < bestScore) {
            bestScore = score;
            best = path;
        }
    }
    return best;
}

// Level by level, and every folder of a level gets an equal share of the
// entries left, so one huge folder can't use up the search for its siblings.
async function _iconsInLevel(dirs, wanted, {entriesLeft, levelsLeft}, cancellable) {
    const share = Math.floor(entriesLeft / dirs.length);
    if (!share)
        return [];

    const children = (await Promise.all(dirs.map(dir => _listChildren(dir, share, cancellable)))).flat();
    const matches = children
        .filter(child => !child.isDirectory && wanted.has(child.file.get_basename()))
        .map(child => child.file.get_path());
    const subdirs = children.filter(child => child.isDirectory).map(child => child.file);
    if (!levelsLeft || !subdirs.length)
        return matches;

    const deeper = await _iconsInLevel(subdirs, wanted,
        {entriesLeft: entriesLeft - children.length, levelsLeft: levelsLeft - 1}, cancellable);
    return [...matches, ...deeper];
}

// One call for the whole folder. The enumerator's own async iterator fetches
// a single file per roundtrip.
async function _listChildren(dir, limit, cancellable) {
    try {
        const enumerator = await dir.enumerate_children_async('standard::name,standard::type',
            Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable);
        const infos = await enumerator.next_files_async(limit, GLib.PRIORITY_DEFAULT, cancellable);
        enumerator.close_async(GLib.PRIORITY_DEFAULT, null).catch(() => {});
        return infos.map(info => ({
            file: enumerator.get_child(info),
            isDirectory: info.get_file_type() === Gio.FileType.DIRECTORY,
        }));
    } catch {
        return [];
    }
}

function _sizeDistance(path, targetSize) {
    if (path.endsWith('.svg'))
        return SVG_SIZE_SCORE;
    if (!targetSize)
        return NO_TARGET_SIZE_SCORE;
    const sizes = [...path.matchAll(ICON_THEME_SIZE_RE)];
    return sizes.length ? Math.abs(Number(sizes.at(-1)[1]) - targetSize) : Infinity;
}

export function themedIcon(name) {
    return new Gio.ThemedIcon({name});
}

// The shell's icon theme never sees the bundled files, only the prefs add
// them to theirs
export function bundledOrThemedIcon(name) {
    if (!name.startsWith(BUNDLED_ICON_PREFIX))
        return Gio.ThemedIcon.new_with_default_fallbacks(name);
    return new Gio.FileIcon({file: BUNDLED_ICON_DIR.get_child(`${name}.svg`)});
}

export function pathOrThemedIcon(value, exists) {
    if (value.startsWith('/')) {
        const file = Gio.File.new_for_path(value);
        return exists ? new Gio.FileIcon({file}) : themedIcon('image-missing');
    }
    return themedIcon(value);
}

// Only parts naming no color take the tint, and without the inherit rule the
// children of a `<g fill>` group lose their own.
const _tintColoredCss = (color, neutralText) =>
    `svg{color:${color}}.${TINT_FILL_CLASS}{fill:${color}}` +
    `.${TINT_INHERIT_CLASS}{fill:inherit}${neutralText
        ? `.${COLOR_SCHEME_TEXT_CLASS},.foreground,.foreground-fill{color:${color};fill:${color}}`
        : ''}`;

// fill="none" is spared because forcing a fill onto a stroke-drawn outline
// paints it as a solid blob. The stroke takes the tint too, which neither
// toolkit does.
const _tintMonoCss = color =>
    `*{fill:${color}!important;color:${color}}` +
    `.${TINT_NO_FILL_CLASS}{fill:none!important}` +
    `.${TINT_STROKE_CLASS}{stroke:${color}!important}`;

function _wantsTint(path, text) {
    return MONO_NAME_RE.test(path) || MONO_DIR_RE.test(path) || MONO_CLASS_RE.test(text);
}

// The accent has to come from the caller, St resolves it from a theme node and
// GTK from Adw, and a stale icon-color would win over it otherwise.
export function symbolicTint(settings, {accent = null, light = false} = {}) {
    if (!settings.get_boolean('enable-custom-icon-style'))
        return DEFAULT_TINT_COLOR;
    const value = settings.get_string(colorKeyFor(settings, 'icon-color', light));
    if (accent && usesAccent(value))
        return accent;
    return value;
}

// size is in DEVICE pixels, 0 leaves the file's own size alone.
export async function tintedSymbolicIcon(value, tint, {size = 0, lookupThemeFile = null, cancellable = null} = {}) {
    const path = typeof value === 'string' && value.startsWith('/')
        ? value
        : lookupThemeFile?.(value);
    const color = _cssColor(tint);
    if (!color || !path?.toLowerCase().endsWith('.svg'))
        return null;

    const key = `${path}\0${color}\0${size}`;
    if (_tintCache.has(key))
        return _tintCache.get(key);

    const gicon = await _tintedIcon(path, color, size, cancellable);
    if (_tintCache.size >= TINT_CACHE_MAX)
        _tintCache.clear();
    _tintCache.set(key, gicon);
    return gicon;
}

export function clearTintCache() {
    _tintCache.clear();
}

export async function tintedSymbolicIconMap(values, tint, options = {}) {
    const map = new Map();
    await Promise.all([...new Set(values)].map(async value => {
        const gicon = await tintedSymbolicIcon(value, tint, options);
        if (gicon)
            map.set(value, gicon);
    }));
    return map;
}

async function _tintedIcon(path, color, size, cancellable) {
    try {
        const bytes = await readFileBytesCapped(Gio.File.new_for_path(path), ICON_FILE_MAX_BYTES, cancellable);
        const text = new TextDecoder('utf-8', {fatal: false}).decode(bytes);
        if (!_wantsTint(path, text))
            return null;
        const svg = _tintedSvg(text, color, size);
        return svg
            ? Gio.BytesIcon.new(GLib.Bytes.new(new TextEncoder().encode(svg)))
            : null;
    } catch {
        return null;
    }
}

// GTK drops fill-rule cutouts on a name-classified symbolic file, so a ring
// arrives as a solid disc. A gicon without a filename escapes both pipelines,
// and the style goes last to outrank one the icon carries itself.
function _tintedSvg(text, color, size) {
    const chroma = _declaresChroma(text);
    const css = chroma
        ? _tintColoredCss(color, _isNeutralTextClass(text))
        : _tintMonoCss(color);
    const body = _markTintTargets(chroma ? _retintNeutrals(text, color) : text, chroma);
    const end = body.lastIndexOf('</svg');
    if (end < 0)
        return null;
    const styled = `${body.slice(0, end)}<style type="text/css">${css}</style>${body.slice(end)}`;
    return size > 0 ? _sizedSvg(styled, size) : styled;
}

// Without this an icon that paints itself black sits invisible on a dark panel.
function _retintNeutrals(text, color) {
    return text.replace(DECLARED_COLOR_RE, (declaration, value) =>
        isChromatic(parseRgb(value)) ? declaration : declaration.replace(value, color));
}

function _markTintTargets(text, chroma) {
    const fillHolders = [];
    let fillAncestors = 0;

    return text.replace(SVG_NODE_RE, (node, closing, name, attrs) => {
        if (name === undefined)
            return node;
        if (closing) {
            if (fillHolders.pop())
                fillAncestors--;
            return node;
        }

        const values = _attrValues(attrs);
        const marks = chroma
            ? _coloredMarks(values, fillAncestors)
            : _monoMarks(values);

        if (!attrs.trimEnd().endsWith('/')) {
            fillHolders.push(values.has('fill'));
            if (values.has('fill'))
                fillAncestors++;
        }

        return marks.length ? _withMarks(node, name, values, marks) : node;
    });
}

function _attrValues(attrs) {
    const values = new Map();
    SVG_ATTR_RE.lastIndex = 0;
    let match;
    while ((match = SVG_ATTR_RE.exec(attrs)) !== null)
        values.set(match[1], match[2] ?? match[3]);

    // Editors write paint into style, and there it wins over the attribute
    for (const [, name, value] of (values.get('style') ?? '').matchAll(STYLE_PAINT_RE))
        values.set(name.toLowerCase(), value.toLowerCase());
    return values;
}

// The two stay mutually exclusive, GtkSvg does not resolve a tie between two
// class rules by source order.
function _coloredMarks(values, fillAncestors) {
    if (fillAncestors > 0)
        return [TINT_INHERIT_CLASS];
    return values.has('fill') ? [] : [TINT_FILL_CLASS];
}

function _monoMarks(values) {
    const marks = [];
    if (values.get('fill') === 'none')
        marks.push(TINT_NO_FILL_CLASS);
    const stroke = values.get('stroke');
    if (stroke !== undefined && stroke !== 'none')
        marks.push(TINT_STROKE_CLASS);
    return marks;
}

function _withMarks(node, name, values, marks) {
    const added = marks.join(' ');
    if (values.has('class'))
        return node.replace(CLASS_ATTR_RE, (_attr, quote, value) => `class=${quote}${value} ${added}${quote}`);

    const head = `<${name}`;
    return `${head} class="${added}"${node.slice(head.length)}`;
}

// GTK and St render the SVG at its own declared size, not the requested one
// (gtkiconpaintable.c), so the size is written into the bytes. Without a
// viewBox one is added from the old size, or the resize would crop.
function _sizedSvg(text, px) {
    // The root can carry a namespace prefix, and MoreWaita ships icons whose
    // root really is <svg:svg>. Anything new is spliced in after the element
    // NAME, because replacing the literal "<svg" would land inside that name.
    const tag = text.match(/<([A-Za-z_][\w.-]*:)?svg\b[^>]*>/);
    if (!tag)
        return text;
    const elementName = tag[0].match(/^<[^\s/>]+/)[0];
    const addAttr = (open, attr) => elementName + attr + open.slice(elementName.length);

    // Inkscape writes single quotes in some icons, and reading those as absent
    // would append a second width and break the XML.
    const attrRe = name => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    const read = name => {
        const found = tag[0].match(attrRe(name));
        return found ? found[1] ?? found[2] : null;
    };
    const asNumber = value => value?.match(/^\s*([0-9.]+)\s*(?:px)?\s*$/)?.[1] ?? null;
    const [width, height] = [read('width'), read('height')];

    let open = tag[0];
    if (!read('viewBox')) {
        const [w, h] = [asNumber(width), asNumber(height)];
        if (!w || !h)
            return text;
        open = addAttr(open, ` viewBox="0 0 ${w} ${h}"`);
    }
    for (const [name, declared] of [['width', width], ['height', height]]) {
        open = declared === null
            ? addAttr(open, ` ${name}="${px}"`)
            : open.replace(attrRe(name), ` ${name}="${px}"`);
    }
    return text.slice(0, tag.index) + open + text.slice(tag.index + tag[0].length);
}

function _declaresChroma(text) {
    DECLARED_COLOR_RE.lastIndex = 0;
    let match;
    while ((match = DECLARED_COLOR_RE.exec(text)) !== null) {
        if (isChromatic(parseRgb(match[1])))
            return true;
    }
    return false;
}

function _isNeutralTextClass(text) {
    const declared = text.match(COLOR_SCHEME_TEXT_RE);
    return !declared || !isChromatic(parseRgb(declared[1]));
}

export function isChromatic(rgb) {
    if (!rgb)
        return false;
    const [r, g, b] = rgb;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return max > 0 && (max - min) / max >= TINT_SAT_THRESHOLD;
}

// An unreadable value is refused, librsvg would render it black. Alpha stays
// because libadwaita's own text color carries one.
function _cssColor(tint) {
    const rgb = parseRgb(tint);
    if (!rgb)
        return null;
    const [r, g, b, alpha] = rgb;
    return alpha < 1
        ? `rgba(${r},${g},${b},${alpha})`
        : `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`;
}

// Colors reach us as #rgb and #rrggbb from gsettings, the same with a trailing
// alpha from St's to_string, and rgb()/rgba() from GTK.
export function parseRgb(color) {
    const hex = color.trim().match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    if (hex) {
        const h = hex[1];
        const wide = h.length > 4;
        const part = i => parseInt(wide ? h.slice(i * 2, i * 2 + 2) : h[i].repeat(2), 16);
        const carriesAlpha = h.length === 4 || h.length === 8;
        return [part(0), part(1), part(2), carriesAlpha ? part(3) / 255 : 1];
    }
    const rgb = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?/i);
    return rgb
        ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4])]
        : null;
}

// GTK and St walk a multi-name icon differently (gtkicontheme.c themes-first,
// st-icon-theme.c names-first), so a known-resolving name goes first and wins
// under both. image-missing sits last for St, and waits for a theme answer.
export function orderThemedNames(candidates, existing, themeKnown = true) {
    if (existing)
        return [existing, ...candidates.filter(n => n !== existing)];
    return themeKnown ? [...candidates, 'image-missing'] : candidates;
}

export function buildSymbolicCandidates(name, useSymbolic) {
    const base = name.replace(MONO_ASSET_SUFFIX_RE, '');
    if (base && base !== name) {
        const variants = MONO_ICON_SUFFIXES.map(suffix => `${base}${suffix}`);
        return useSymbolic ? [...variants, name, base] : [base, name];
    }

    if (MONO_ICON_NAME_RE.test(name))
        return [name];

    const variants = MONO_ICON_SUFFIXES.map(suffix => `${name}${suffix}`);
    return useSymbolic ? [...variants, name] : [name, ...variants];
}

export async function writeCachedIcon(appId, pngBytes) {
    const path = _cachedIconPath(appId);
    if (!path)
        return null;
    const file = Gio.File.new_for_path(path);

    try {
        if (await fileExists(path)) {
            const existing = await readFileBytes(file);
            if (_bytesEqual(existing, pngBytes))
                return path;
        }

        await file.replace_contents_async(
            GLib.Bytes.new(pngBytes),
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            null
        );
        return path;
    } catch (e) {
        warnOnce(`icon-cache-write:${appId}`, `iconCache: write failed for ${appId}: ${e.message}`);
        return null;
    }
}

export function deleteCachedIcon(appId) {
    const path = _cachedIconPath(appId);
    if (!path)
        return;
    const file = Gio.File.new_for_path(path);
    try {
        file.delete(null);
    } catch { /* gone */ }
}

function _cachedIconPath(appId) {
    // An app-config key reaches here as the file name, and an imported sync
    // file or a hand-edited dconf value never passed through sanitizeAppId.
    // GLib.build_filenamev keeps a '..' hop, Gio.File then resolves it.
    if (!appId || appId.includes('/'))
        return null;
    const dir = _ensureCacheDir();
    return GLib.build_filenamev([dir, `${appId}.png`]);
}

function _ensureCacheDir() {
    if (_cacheDirPath)
        return _cacheDirPath;
    _cacheDirPath = GLib.build_filenamev([GLib.get_user_cache_dir(), ICON_CACHE_SUBDIR]);
    const dir = Gio.File.new_for_path(_cacheDirPath);
    if (!dir.query_exists(null)) {
        try {
            dir.make_directory_with_parents(null);
        } catch (e) {
            warnOnce('icon-cache-dir', `iconCache: could not create ${_cacheDirPath}: ${e.message}`);
        }
    }
    return _cacheDirPath;
}

function _bytesEqual(a, b) {
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i])
            return false;
    }

    return true;
}
