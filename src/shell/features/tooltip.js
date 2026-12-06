import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {displayAppName} from '../../shared/appConfig.js';
import {clearIds, removeTimer} from '../../shared/lifecycle.js';
import {isDisposed, trackDisposal} from '../disposal.js';
import {panelCopies} from '../panelCopies.js';

// Tray titles are app-provided and unbounded, so a long one would stretch
// the tooltip across the panel and off the monitor.
const TOOLTIP_MAX_WIDTH_PX = 400;

const TOOLTIP_GAP_PX = 5;

const TOOLTIP_FADE_MS = 200;

// The SNI spec lets tooltip text carry the notification markup subset, and
// the label takes it as plain text.
const MARKUP_BREAK_RE = /<br\s*\/?>/gi;
const MARKUP_TAG_RE = /<[^>]*>/g;
const MARKUP_ENTITY_RE = /&(amp|lt|gt|quot|apos);/g;
const MARKUP_ENTITIES = Object.freeze({amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"});

// Centered so the painted pill has the same box in the panel, the drawer and
// the popup. In a panel it still takes pointer events over the full bar
// height, so a click on the screen edge above or below the pill lands.
const TrayActor = GObject.registerClass({GTypeName: 'BetterTrayIconsTrayActor'},
    class TrayActor extends St.Bin {
        vfunc_pick(pickContext) {
            super.vfunc_pick(pickContext);
            const span = this._barSpan();
            if (span)
                this.pick_box(pickContext, new Clutter.ActorBox({x1: 0, y1: span[0], x2: this.width, y2: span[1]}));
        }

        // Clutter culls the pick by the paint volume, so it has to reach the
        // bar edges too
        vfunc_get_paint_volume(volume) {
            if (!super.vfunc_get_paint_volume(volume))
                return false;
            const span = this._barSpan();
            if (!span)
                return true;
            const origin = volume.get_origin();
            const top = Math.min(origin.y, span[0]);
            const bottom = Math.max(origin.y + volume.get_height(), span[1]);
            volume.set_origin(new Graphene.Point3D({x: origin.x, y: top, z: origin.z}));
            volume.set_height(bottom - top);
            return true;
        }

        // The panel's top and bottom in our own coordinates. A vertical
        // panel's full height is the whole screen column, so it has none.
        _barSpan() {
            const panel = this.reactive ? panelCopies().find(copy => copy.contains(this))?.panel : null;
            if (!panel || panel.width <= panel.height)
                return null;
            const [panelX, panelY] = panel.get_transformed_position();
            const [, , top] = this.transform_stage_point(panelX, panelY);
            const [, , bottom] = this.transform_stage_point(panelX, panelY + panel.height);
            return [top, bottom];
        }
    });

export function createTrayActor(settings) {
    const actor = trackDisposal(new TrayActor({
        reactive: true,
        can_focus: true,
        track_hover: true,
        y_expand: true,
        x_expand: false,
        y_align: Clutter.ActorAlign.CENTER,
        x_align: Clutter.ActorAlign.CENTER,
    }));

    const tooltip = new Tooltip(actor, settings);

    return {actor, tooltip};
}

export function syncTooltip(actor, tooltip, settings) {
    if (!tooltip)
        return;
    if (actor.hover && settings.get_boolean('enable-tooltips'))
        tooltip.trigger();
    else
        tooltip.hide();
}

/**
 * Picks the text an item's hover label shows, which the Quick Settings row
 * and the copies on other monitors take over from it. The user's rename wins,
 * then the title the item publishes. An item that publishes only a tooltip,
 * as Electron does, shows that before a name guessed from its process.
 */
export function hoverTitle(config, {fallback = null, title = null, toolTip = null} = {}) {
    const isToolTipNamed = !config.custom_title && !title;
    const toolTipLine = isToolTipNamed ? plainToolTipLine(toolTip) : null;
    return toolTipLine || displayAppName(config, fallback);
}

// The label is one line, so the description only stands in for a missing title
function plainToolTipLine(toolTip) {
    if (!toolTip)
        return null;
    return [toolTip.title, toolTip.description].map(plainText).find(Boolean) ?? null;
}

function plainText(markup) {
    return markup
        .replace(MARKUP_BREAK_RE, ' ')
        .replace(MARKUP_TAG_RE, '')
        .replace(MARKUP_ENTITY_RE, (_entity, name) => MARKUP_ENTITIES[name])
        .replace(/\s+/g, ' ')
        .trim();
}

// The accessible name follows the tooltip switch so screen readers and the
// tooltip announce the same thing, or nothing at all.
export function applyTitle(actor, tooltip, settings, title) {
    const show = settings.get_boolean('enable-tooltips');
    actor.accessible_name = show && title ? title : '';
    if (tooltip)
        tooltip.text = title;
    // A Background Apps row labels itself with the title
    actor._trayTitle = title;
    actor._trayTitleChanged?.();
}

export class Tooltip {
    constructor(sourceActor, settings) {
        this._sourceActor = sourceActor;
        this._settings = settings;
        this._timeoutId = 0;

        this._label = new St.Label({
            style_class: 'dash-label',
            text: '',
            visible: false,
            opacity: 0,
        });
        // A short label still shrinks to fit under max-width, which a fixed
        // width would not allow, and ellipsizing needs the bound to do anything.
        this._label.set_style(`max-width: ${TOOLTIP_MAX_WIDTH_PX}px;`);
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        trackDisposal(this._label);

        // A direct uiGroup child sits above the panel and every window,
        // addChrome would drop it under top_window_group.
        Main.layoutManager.uiGroup.add_child(this._label);
    }

    set text(text) {
        const newText = text || '';
        if (this._label.text !== newText)
            this._label.text = newText;
    }

    trigger() {
        clearIds(this, removeTimer, '_timeoutId');

        const delay = this._settings.get_int('tooltip-delay');

        if (delay === 0) {
            this._show();
            return;
        }

        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._timeoutId = 0;
            this._show();
            return GLib.SOURCE_REMOVE;
        });
    }

    _show() {
        if (!this._sourceActor.get_parent())
            return;
        if (!this._label.text)
            return;

        this._label.get_parent().set_child_above_sibling(this._label, null);

        const [x, y] = this._sourceActor.get_transformed_position();
        const [w, h] = this._sourceActor.get_transformed_size();
        const labelWidth = this._label.get_width();
        const labelHeight = this._label.get_height();

        const position = this._settings.get_string('tooltip-position');

        let targetX = x + (w / 2) - (labelWidth / 2);
        let targetY = position === 'bottom'
            ? y + h + TOOLTIP_GAP_PX
            : y - labelHeight - TOOLTIP_GAP_PX;

        const monitor = Main.layoutManager.findMonitorForActor(this._sourceActor);
        if (monitor) {
            const minX = monitor.x + TOOLTIP_GAP_PX;
            const maxX = monitor.x + monitor.width - labelWidth - TOOLTIP_GAP_PX;
            targetX = Math.max(minX, Math.min(targetX, maxX));

            if (position === 'bottom' && (targetY + labelHeight > monitor.y + monitor.height))
                targetY = y - labelHeight - TOOLTIP_GAP_PX;
            else if (position === 'top' && (targetY < monitor.y))
                targetY = y + h + TOOLTIP_GAP_PX;
        }

        this._label.set_position(Math.round(targetX), Math.round(targetY));
        this._label.show();
        this._label.ease({
            opacity: 255,
            duration: TOOLTIP_FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    hide() {
        clearIds(this, removeTimer, '_timeoutId');

        if (this._label.visible) {
            this._label.remove_transition('opacity');
            this._label.opacity = 0;
            this._label.hide();
        }
    }

    destroy() {
        clearIds(this, removeTimer, '_timeoutId');
        if (!isDisposed(this._label)) {
            this._label.get_parent().remove_child(this._label);
            this._label.destroy();
        }
        this._label = null;
        this._sourceActor = null;
    }
}
