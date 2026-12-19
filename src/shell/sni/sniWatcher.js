import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {warn, warnOnce, error} from '../../shared/logging.js';
import {isCancelledError} from '../../shared/asyncIo.js';
import {clearIds, disposeAll, removeTimer} from '../../shared/lifecycle.js';
import {getItemAddress, callDBusDaemon} from '../dbusCalls.js';
import {TrayIcon} from './trayIcon.js';
import {forwardDragStateToIndicator} from '../features/dragAndDrop.js';

const INITIAL_SCAN_DELAY_MS = 500;

const KDE_WATCHER_BUS_NAME = 'org.kde.StatusNotifierWatcher';

const FREEDESKTOP_WATCHER_BUS_NAME = 'org.freedesktop.StatusNotifierWatcher';

const WATCHER_INTERFACE_NAME = 'org.kde.StatusNotifierWatcher';

const WATCHER_OBJECT_PATH = '/StatusNotifierWatcher';

const DEFAULT_ITEM_OBJECT_PATH = '/StatusNotifierItem';

export class SniWatcher {
    constructor(interfaces, indicator, settings) {
        this._interfaces = interfaces;
        this._indicator = indicator;
        this._settings = settings;

        this._items = new Map();
        this._pending = new Map();
        this._dbusImpl = null;

        this._kdeWatcherId = 0;
        this._freedesktopWatcherId = 0;
        this._retryWatchId = 0;
        this._nameWatchers = new Map();
        this._cancellable = new Gio.Cancellable();

        // Both bus names trigger a scan when owned. Run it once.
        this._scanTimeoutId = 0;
        this._hasScanned = false;

        this._itemProxyClass = Gio.DBusProxy.makeProxyWrapper(this._interfaces.item);
    }

    enable() {
        this._claimWatcher();
    }

    disable() {
        this._cancellable.cancel();
        clearIds(this, removeTimer, '_scanTimeoutId');
        clearIds(this, Gio.bus_unwatch_name, '_retryWatchId');
        this._releaseWatcher();

        this._items.forEach(item => item.destroy());
        this._items.clear();
        this._pending.clear();
        this._nameWatchers.forEach(({watcherId}) => Gio.bus_unwatch_name(watcherId));
        this._nameWatchers.clear();
    }

    _claimWatcher() {
        try {
            const nodeInfo = Gio.DBusNodeInfo.new_for_xml(this._interfaces.watcher);
            const interfaceInfo = nodeInfo.lookup_interface(WATCHER_INTERFACE_NAME);

            const impl = Gio.DBusExportedObject.wrapJSObject(interfaceInfo, this);
            impl.export(Gio.DBus.session, WATCHER_OBJECT_PATH);
            // Set after the export, the signal emitters below fire on any
            // non null _dbusImpl.
            this._dbusImpl = impl;

            this._hasScanned = false;

            const onOwned = () => {
                this._scheduleInitialScan();
            };

            // DO_NOT_QUEUE routes a second instance to _onWatcherTaken
            // instead of the bus queue. REPLACE is omitted, it only takes the
            // name from owners that opted in via ALLOW_REPLACEMENT.
            const ownFlags = Gio.BusNameOwnerFlags.DO_NOT_QUEUE;

            this._kdeWatcherId = Gio.bus_own_name(
                Gio.BusType.SESSION,
                KDE_WATCHER_BUS_NAME,
                ownFlags,
                null,
                onOwned,
                () => this._onWatcherTaken(KDE_WATCHER_BUS_NAME)
            );

            this._freedesktopWatcherId = Gio.bus_own_name(
                Gio.BusType.SESSION,
                FREEDESKTOP_WATCHER_BUS_NAME,
                ownFlags,
                null,
                onOwned,
                () => this._onWatcherTaken(FREEDESKTOP_WATCHER_BUS_NAME)
            );
        } catch (e) {
            // Another tray extension in this shell got to the path first, both
            // export onto the one session connection the shell process has.
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) {
                this._onWatcherTaken(KDE_WATCHER_BUS_NAME);
                return;
            }
            error('SniWatcher: Failed to enable', e);
            this.disable();
        }
    }

    // A GError stack says nothing about the one thing that helps here, which
    // tray extension to turn off.
    async _onWatcherTaken(name) {
        const owner = await this._nameOwner(name);
        if (this._cancellable.is_cancelled())
            return;

        this._waitForWatcherName(name);

        const holder = owner === Gio.DBus.session.get_unique_name()
            ? `another tray extension inside this shell (${owner})`
            : owner || 'another StatusNotifierWatcher';
        warnOnce('watcher-taken',
            `SniWatcher: ${name} is held by ${holder}. Turn that tray extension off, ` +
            'this one takes the name over on its own.');
    }

    // Taking over the moment the other side lets go saves the user a relogin.
    // One watch for the whole session, a re-armed one would fire itself on a
    // name that is already gone.
    _waitForWatcherName(name) {
        if (this._retryWatchId)
            return;

        this._retryWatchId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            name,
            Gio.BusNameWatcherFlags.NONE,
            null,
            () => this._retakeWatcher()
        );
    }

    _retakeWatcher() {
        this._releaseWatcher();
        this._claimWatcher();
    }

    _releaseWatcher() {
        clearIds(this, Gio.bus_unown_name, '_kdeWatcherId', '_freedesktopWatcherId');
        disposeAll(this, 'unexport', '_dbusImpl');
    }

    _scheduleInitialScan() {
        if (this._hasScanned)
            return;
        this._hasScanned = true;

        // Clients register their items only after they see the watcher
        // appear on the bus.
        this._scanTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, INITIAL_SCAN_DELAY_MS, () => {
            this._initialScan();
            this._scanTimeoutId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    async _initialScan() {
        try {
            const result = await callDBusDaemon(Gio.DBus.session,
                'ListNames', null, new GLib.VariantType('(as)'), this._cancellable);

            const [names] = result.deep_unpack();

            // KDE's KStatusNotifierItem registers as
            // org.kde.StatusNotifierItem-PID-ID, Chromium and Electron use
            // the freedesktop variant when they claim a well-known name at all.
            const itemNames = names.filter(name =>
                name.startsWith('org.kde.StatusNotifierItem') ||
                name.startsWith('org.freedesktop.StatusNotifierItem'));

            const owners = await Promise.all(
                itemNames.map(name => this._nameOwner(name)));
            // Some owners can answer before a disable and the rest never
            this._cancellable.set_error_if_cancelled();

            // A client that owns a name but registered an object path is
            // already in, and its item may not live at the default path.
            // A second name at the default path is another tray, see _nameForId.
            for (const [index, name] of itemNames.entries()) {
                const owner = owners[index];
                if (owner && !this._ownerHasItemElsewhere(owner))
                    this._registerItem(owner, DEFAULT_ITEM_OBJECT_PATH, name);
            }
        } catch (e) {
            if (!isCancelledError(e))
                warn(`SniWatcher: Initial scan failed: ${e.message}`);
        }
    }

    async RegisterStatusNotifierItemAsync(params, invocation) {
        const service = params[0];
        const sender = invocation.get_sender();

        // libappindicator and Ayatana clients pass an object path here, like
        // /org/ayatana/NotificationItem/..., KDE clients pass their bus name.
        let busName = sender || service;
        let objectPath = DEFAULT_ITEM_OBJECT_PATH;
        let watchedName;

        // Electron 43.4.1 glues the object path onto the bus name
        let serviceName = service;
        const pathStart = service.indexOf('/');
        if (pathStart > 0) {
            serviceName = service.slice(0, pathStart);
            objectPath = service.slice(pathStart);
        }

        if (service.startsWith('/')) {
            objectPath = service;
        } else if (serviceName.startsWith('org.kde') || serviceName.startsWith('org.freedesktop')) {
            // Only the bus-name owner may register an item under that name,
            // otherwise any app could plant an icon for another one.
            if (sender && !await this._senderOwnsName(sender, serviceName)) {
                invocation.return_dbus_error(
                    'org.freedesktop.DBus.Error.AccessDenied',
                    `Sender does not own ${serviceName}`
                );
                return;
            }
            busName = sender || serviceName;
            watchedName = serviceName;
        }

        // A proxy on an invalid path never reports back, the item would
        // stay pending
        if (!GLib.Variant.is_object_path(objectPath)) {
            invocation.return_dbus_error(
                'org.freedesktop.DBus.Error.InvalidArgs',
                `${objectPath} is not an object path`
            );
            return;
        }

        this._registerItem(busName, objectPath, watchedName);

        invocation.return_value(null);
    }

    // Spec-required and signal-only. Clients wait for this signal
    // before showing their tray icons.
    RegisterStatusNotifierHostAsync(params, invocation) {
        this._dbusImpl.emit_signal('StatusNotifierHostRegistered', null);

        invocation.return_value(null);
    }

    get RegisteredStatusNotifierItems() {
        return Array.from(this._items.keys());
    }

    get IsStatusNotifierHostRegistered() {
        return true;
    }

    get ProtocolVersion() {
        return 0;
    }

    async _senderOwnsName(sender, name) {
        return await this._nameOwner(name) === sender;
    }

    async _nameOwner(name) {
        try {
            const result = await callDBusDaemon(Gio.DBus.session,
                'GetNameOwner', new GLib.Variant('(s)', [name]),
                new GLib.VariantType('(s)'), this._cancellable);
            return result.deep_unpack()[0];
        } catch {
            return null;
        }
    }

    _ownerHasItemElsewhere(owner) {
        const defaultId = getItemAddress(owner, DEFAULT_ITEM_OBJECT_PATH);
        const isElsewhere = (id, busName) => busName === owner && id !== defaultId;
        return [...this._items].some(([id, item]) => isElsewhere(id, item.busName)) ||
            [...this._pending].some(([id, busName]) => isElsewhere(id, busName));
    }

    _registerItem(busName, objectPath, watchedName = busName) {
        busName = this._nameForId(busName, objectPath, watchedName);
        const id = getItemAddress(busName, objectPath);

        if (this._items.has(id) || this._pending.has(id))
            return;

        this._pending.set(id, busName);
        this._watchName(id, watchedName);

        // Calls go to the registered name, see callItem
        new this._itemProxyClass(
            Gio.DBus.session,
            watchedName,
            objectPath,
            (proxy, proxyError) => {
                // The owner died mid-registration or the watcher was disabled.
                // Inserting anyway would leave a ghost icon, the vanish
                // cleanup already ran and took the name watch with it.
                if (!this._pending.delete(id))
                    return;

                if (proxyError) {
                    warn(`SniWatcher: Failed to create proxy for ${id}: ${proxyError.message}`);
                    this._unwatchName(id);
                    return;
                }

                const item = new TrayIcon(
                    this._interfaces.menu,
                    busName,
                    objectPath,
                    this._settings,
                    proxy,
                    (itemId, actor) => this._indicator.addIcon(itemId, actor),
                    itemId => this._onItemDestroyed(itemId),
                    actor => this._indicator._handleIconClick(actor),
                    forwardDragStateToIndicator(this._indicator),
                    () => this._indicator.queueUpdateLayout(),
                    () => this._indicator.queueShownIconsPublish()
                );

                item.id = id;
                this._items.set(id, item);
                // Emitted only now so a consumer that answers by reading
                // RegisteredStatusNotifierItems finds the item, and an item
                // whose proxy failed is never announced.
                this._dbusImpl.emit_signal('StatusNotifierItemRegistered',
                    GLib.Variant.new('(s)', [id]));
            }
        );
    }

    // Electron 43.4.0 serves every tray of a process at one path,
    // each under its own name, so a second name keys its item by that name
    _nameForId(busName, objectPath, watchedName) {
        const takenName = this._nameWatchers.get(getItemAddress(busName, objectPath))?.name;
        const isSecondName = ![undefined, busName, watchedName].includes(takenName);
        return isSecondName ? watchedName : busName;
    }

    // One watch per item name, the daemon filters per match rule, so the
    // shell only wakes for names it tracks. A client drops its item by
    // releasing the name it registered while its connection lives on.
    _watchName(id, name) {
        if (this._nameWatchers.has(id) || name.startsWith('/'))
            return;
        const watcherId = Gio.bus_watch_name(
            Gio.BusType.SESSION,
            name,
            Gio.BusNameWatcherFlags.NONE,
            null,
            () => this._onNameVanished(id)
        );
        this._nameWatchers.set(id, {name, watcherId});
    }

    _unwatchName(id) {
        const watch = this._nameWatchers.get(id);
        if (!watch)
            return;

        Gio.bus_unwatch_name(watch.watcherId);
        this._nameWatchers.delete(id);
    }

    _onNameVanished(id) {
        this._items.get(id)?.destroy();

        if (this._pending.delete(id))
            this._unwatchName(id);
    }

    _onItemDestroyed(id) {
        this._unwatchName(id);
        this._items.delete(id);
        this._indicator.removeIcon(id);

        if (this._dbusImpl)
            this._dbusImpl.emit_signal('StatusNotifierItemUnregistered', GLib.Variant.new('(s)', [id]));
    }
}
