import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {readFileText} from '../shared/asyncIo.js';

// Separates the bus name from the object path in a tray item's address, D-Bus
// allows it in neither half. Kept apart from APP_ID_SPLIT_SEPARATOR because
// this one is a wire format other processes read.
const SNI_ITEM_ADDRESS_SEPARATOR = '@';

const INTERFACE_FILES = Object.freeze({
    item: 'StatusNotifierItem.xml',
    watcher: 'StatusNotifierWatcher.xml',
    menu: 'DBusMenu.xml',
});

// The spec's ToolTip is icon name, icon pixmaps, title and description
const TOOL_TIP_SIGNATURE = '(sa(iiay)ss)';
const TOOL_TIP_TITLE_INDEX = 2;
const TOOL_TIP_DESCRIPTION_INDEX = 3;

export function getItemAddress(busName, objectPath) {
    return `${busName}${SNI_ITEM_ADDRESS_SEPARATOR}${objectPath}`;
}

export async function loadInterfaces(extensionDir) {
    const dir = extensionDir.get_child('interfaces');
    const entries = await Promise.all(Object.entries(INTERFACE_FILES).map(
        async ([key, name]) => [key, await readFileText(dir.get_child(name))]));
    return Object.fromEntries(entries);
}

// A peer can put any D-Bus type behind a property the spec declares as 's', so
// anything else is dropped here rather than throwing mid icon update.
export async function refreshStringOnProxy(proxy, propertyName) {
    const value = await refreshPropertyOnProxy(proxy, propertyName);
    if (typeof value !== 'string')
        return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

// Callers reading a pixmap opt out of the cache, a peer-sized variant would
// otherwise sit in shell memory for the app's lifetime.
export async function refreshPropertyOnProxy(proxy, propertyName, {cache = true} = {}) {
    const variant = await _readProperty(proxy, propertyName);
    if (!variant)
        return null;
    if (cache)
        proxy.set_cached_property(propertyName, variant);
    return variant.deep_unpack();
}

// Only the two texts leave here, the tooltip's own pixmaps are peer-sized and
// never shown. A peer serving another type reads as no tooltip.
export async function refreshToolTipOnProxy(proxy) {
    const variant = await _readProperty(proxy, 'ToolTip');
    if (variant?.get_type_string() !== TOOL_TIP_SIGNATURE)
        return null;
    const text = index => variant.get_child_value(index).get_string()[0];
    return {title: text(TOOL_TIP_TITLE_INDEX), description: text(TOOL_TIP_DESCRIPTION_INDEX)};
}

async function _readProperty(proxy, propertyName) {
    try {
        const result = await proxy.get_connection().call(
            proxy.get_name(),
            proxy.get_object_path(),
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', [proxy.get_interface_name(), propertyName]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null
        );
        return result.get_child_value(0).get_variant();
    } catch {
        return null;
    }
}

export function callDBusDaemon(connection, method, params, replyType) {
    return connection.call(
        'org.freedesktop.DBus',
        '/org/freedesktop/DBus',
        'org.freedesktop.DBus',
        method,
        params,
        replyType,
        Gio.DBusCallFlags.NONE,
        -1,
        null
    );
}
