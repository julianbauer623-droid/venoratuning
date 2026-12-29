import Foundation
import CoreBluetooth
import WebKit

/// Native CoreBluetooth-Brücke für die in der WKWebView laufende Web-App.
///
/// Die Seite spricht uns über `window.webkit.messageHandlers.venoraBLE.postMessage(...)` an
/// (siehe bridge.js). Jeder Aufruf wird auf einer seriellen Queue abgearbeitet; CoreBluetooth-
/// Delegate-Callbacks laufen auf derselben Queue, dadurch gibt es keine Wettläufe.
/// Antworten gehen als JSON zurück an JavaScript, Ereignisse (Scan-Ergebnisse, Notifications,
/// Trennung) über `window.__VENORA_BLE_EVENT__(...)`.
final class BluetoothBridge: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {

    // MARK: - Typen

    private typealias Reply = (Any?, String?) -> Void

    private struct Pending {
        let completion: Reply
        let charKey: String
        let token: UUID
    }

    private struct ConnectRequest {
        let peripheral: CBPeripheral
        let completion: Reply
        let token: UUID
    }

    private struct DisconnectRequest {
        let peripheral: CBPeripheral
        let completion: Reply
        let token: UUID
    }

    // MARK: - Zustand (nur auf `queue`)

    private let queue = DispatchQueue(label: "org.venoratuning.ble", qos: .userInitiated)
    private weak var webView: WKWebView?

    private var central: CBCentralManager?
    private var centralReady = false

    private var scanning = false
    private var wantsScan = false
    private var scanServices: [CBUUID] = []
    private var scanResults: [String: (name: String, rssi: Int)] = [:]
    private var pendingScanStart: Reply?

    private var peripherals: [String: CBPeripheral] = [:]
    private var connectRequest: ConnectRequest?
    private var connectServiceUUIDs: [CBUUID] = []
    private var connectedPeripheral: CBPeripheral?
    private var discoveredServices: [CBService] = []
    private var characteristics: [String: CBCharacteristic] = [:]
    private var pendingDisconnect: DisconnectRequest?

    private var pendingReads: [String: Pending] = [:]
    private var pendingNotifies: [String: Pending] = [:]
    private var pendingWritesByChar: [String: Pending] = [:]
    private var pendingWritesByToken: [UUID: String] = [:]
    private var queuedWrites: [(data: Data, characteristic: CBCharacteristic)] = []

    // MARK: - Setup

    func attach(webView: WKWebView) {
        self.webView = webView
        queue.async { [weak self] in
            self?.ensureCentral()
        }
    }

    private func ensureCentral() {
        guard central == nil else { return }
        // Suche mit Duplikaten liefern wir selbst gefiltert aus (RSSI/Name-Änderungen).
        central = CBCentralManager(
            delegate: self,
            queue: queue,
            options: [CBCentralManagerOptionShowPowerAlertKey: true]
        )
    }

    // MARK: - Einstieg von JavaScript

    func handle(method: String, params: [String: Any], completion: @escaping (Any?, String?) -> Void) {
        queue.async { [weak self] in
            guard let self = self else {
                DispatchQueue.main.async { completion(nil, "Bluetooth-Brücke nicht verfügbar.") }
                return
            }
            self.ensureCentral()
            switch method {
            case "startScan":
                self.startScan(params: params, completion: completion)
            case "stopScan":
                self.stopScan(completion: completion)
            case "connect":
                self.connect(params: params, completion: completion)
            case "disconnect":
                self.disconnect(params: params, completion: completion)
            case "read":
                self.read(params: params, completion: completion)
            case "write":
                self.write(params: params, completion: completion)
            case "notify":
                self.notify(params: params, completion: completion)
            default:
                self.finish(completion, Self.errorResult("Unbekannte Bluetooth-Methode: \(method)", "NotSupportedError"))
            }
        }
    }

    // MARK: - Antworten & Ereignisse

    private static func errorResult(_ message: String, _ name: String = "NetworkError") -> [String: Any] {
        return ["ok": false, "error": ["message": message, "name": name]]
    }

    private func finish(_ completion: @escaping Reply, _ result: [String: Any]) {
        DispatchQueue.main.async {
            completion(result, nil)
        }
    }

    /// Schickt ein Ereignis als JSON-Objekt an `window.__VENORA_BLE_EVENT__`.
    private func emit(_ payload: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript("window.__VENORA_BLE_EVENT__ && window.__VENORA_BLE_EVENT__(\(json));", completionHandler: nil)
        }
    }

    private func stateMessage(_ state: CBManagerState) -> String {
        switch state {
        case .poweredOff:
            return "Bluetooth ist ausgeschaltet. Bitte in den iPhone-Einstellungen aktivieren."
        case .unauthorized:
            return "Bluetooth-Berechtigung fehlt. Bitte in den iOS-Einstellungen unter Datenschutz → Bluetooth erlauben."
        case .unsupported:
            return "Dieses Gerät unterstützt kein Bluetooth LE."
        case .resetting:
            return "Bluetooth wird gerade zurückgesetzt. Bitte kurz warten und erneut versuchen."
        default:
            return "Bluetooth ist noch nicht bereit. Bitte kurz warten und erneut versuchen."
        }
    }

    private func stateErrorName(_ state: CBManagerState) -> String {
        switch state {
        case .poweredOff, .unauthorized:
            return "NotAllowedError"
        case .unsupported:
            return "NotSupportedError"
        default:
            return "NetworkError"
        }
    }

    // MARK: - Suche

    private func startScan(params: [String: Any], completion: @escaping Reply) {
        guard let central = central else {
            finish(completion, Self.errorResult("Bluetooth ist nicht verfügbar.", "NotSupportedError"))
            return
        }
        if scanning || pendingScanStart != nil {
            finish(completion, Self.errorResult("Es läuft bereits eine Gerätesuche.", "InvalidStateError"))
            return
        }
        let wanted = (params["services"] as? [String]) ?? []
        scanServices = wanted.compactMap { CBUUID(string: $0) }
        wantsScan = true
        switch central.state {
        case .poweredOn:
            centralReady = true
            beginScan(completion: completion)
        case .poweredOff, .unauthorized, .unsupported:
            wantsScan = false
            finish(completion, Self.errorResult(stateMessage(central.state), stateErrorName(central.state)))
        default:
            // Kaltstart: Auf die erste Zustandsmeldung warten (Antwort kommt aus centralManagerDidUpdateState).
            pendingScanStart = completion
        }
    }

    private func beginScan(completion: @escaping Reply) {
        guard let central = central else { return }
        scanResults.removeAll()
        scanning = true
        let filter = scanServices.isEmpty ? nil : scanServices
        central.scanForPeripherals(withServices: filter, options: nil)
        finish(completion, ["ok": true, "result": ["scanning": true]])
    }

    private func stopScan(completion: @escaping Reply) {
        wantsScan = false
        if let pending = pendingScanStart {
            pendingScanStart = nil
            finish(pending, Self.errorResult("Gerätesuche abgebrochen.", "NotFoundError"))
        }
        if scanning {
            central?.stopScan()
            scanning = false
        }
        scanResults.removeAll()
        finish(completion, ["ok": true])
    }

    func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        guard scanning else { return }
        let id = peripheral.identifier.uuidString
        if peripherals[id] == nil {
            peripherals[id] = peripheral
            peripheral.delegate = self
        }
        let advName = (advertisementData[CBAdvertisementDataLocalNameKey] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = (advName?.isEmpty == false ? advName : nil) ?? peripheral.name ?? ""
        let rssi = RSSI.intValue
        if let existing = scanResults[id], existing.name == name, abs(existing.rssi - rssi) < 4 {
            return
        }
        scanResults[id] = (name: name, rssi: rssi)
        let devices: [[String: Any]] = scanResults.map { key, value in
            ["id": key, "name": value.name, "rssi": value.rssi]
        }
        emit(["type": "scan", "devices": devices])
    }

    // MARK: - Verbinden / Trennen

    private func connect(params: [String: Any], completion: @escaping Reply) {
        guard let central = central else {
            finish(completion, Self.errorResult("Bluetooth ist nicht verfügbar.", "NotSupportedError"))
            return
        }
        guard central.state == .poweredOn else {
            finish(completion, Self.errorResult(stateMessage(central.state), stateErrorName(central.state)))
            return
        }
        guard let id = params["id"] as? String, let peripheral = peripherals[id] else {
            finish(completion, Self.errorResult("Gerät nicht gefunden. Bitte erneut suchen.", "NotFoundError"))
            return
        }
        if let running = connectRequest {
            finish(running.completion, Self.errorResult("Es läuft bereits ein Verbindungsaufbau.", "InvalidStateError"))
            connectRequest = nil
        }
        if scanning {
            central.stopScan()
            scanning = false
        }
        wantsScan = false
        let services = (params["services"] as? [String]) ?? []
        connectServiceUUIDs = services.compactMap { CBUUID(string: $0) }
        peripheral.delegate = self
        let token = UUID()
        connectRequest = ConnectRequest(peripheral: peripheral, completion: completion, token: token)
        central.connect(peripheral, options: nil)

        // Sicherheits-Timeout: 12 Sekunden
        queue.asyncAfter(deadline: .now() + 12) { [weak self] in
            guard let self = self, let req = self.connectRequest, req.token == token else { return }
            self.connectRequest = nil
            self.central?.cancelPeripheralConnection(req.peripheral)
            self.finish(
                req.completion,
                Self.errorResult("Zeitüberschreitung beim Verbinden mit dem Roller. Ist er eingeschaltet und in Reichweite?", "NetworkError")
            )
        }
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard let req = connectRequest, req.peripheral === peripheral else {
            central.cancelPeripheralConnection(peripheral)
            return
        }
        connectedPeripheral = peripheral
        discoveredServices = []
        characteristics = [:]
        peripheral.delegate = self
        let filter = connectServiceUUIDs.isEmpty ? nil : connectServiceUUIDs
        peripheral.discoverServices(filter)
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        let text = error?.localizedDescription ?? "unbekannter Fehler"
        failConnect(peripheral, message: "Verbindung zum Roller fehlgeschlagen: \(text)")
    }

    func centralManager(
        _ central: CBCentralManager,
        didDisconnectPeripheral peripheral: CBPeripheral,
        error: Error?
    ) {
        let id = peripheral.identifier.uuidString

        if let pending = connectRequest, pending.peripheral === peripheral {
            connectRequest = nil
            finish(pending.completion, Self.errorResult("Verbindung zum Roller wurde unterbrochen: \(error?.localizedDescription ?? "getrennt").", "NetworkError"))
        }
        if let pd = pendingDisconnect, pd.peripheral === peripheral {
            pendingDisconnect = nil
            finish(pd.completion, ["ok": true, "result": ["disconnected": true]])
        }
        if connectedPeripheral === peripheral {
            connectedPeripheral = nil
            discoveredServices = []
            characteristics = [:]
            queuedWrites.removeAll()
            emit(["type": "disconnected", "id": id])
        }
        failAllPendingCallbacks(message: "Verbindung zum Roller getrennt.")
    }

    private func failConnect(_ peripheral: CBPeripheral, message: String) {
        guard let req = connectRequest, req.peripheral === peripheral else { return }
        connectRequest = nil
        central?.cancelPeripheralConnection(peripheral)
        finish(req.completion, Self.errorResult(message, "NetworkError"))
    }

    private func disconnect(params: [String: Any], completion: @escaping Reply) {
        guard let id = params["id"] as? String, let peripheral = peripherals[id] else {
            finish(completion, ["ok": true, "result": ["disconnected": true]])
            return
        }
        if let req = connectRequest, req.peripheral === peripheral {
            connectRequest = nil
            finish(req.completion, Self.errorResult("Verbindung abgebrochen.", "NetworkError"))
        }
        if pendingDisconnect != nil {
            let old = pendingDisconnect!
            pendingDisconnect = nil
            finish(old.completion, ["ok": true, "result": ["disconnected": true]])
        }
        guard peripheral.state != .disconnected || connectedPeripheral === peripheral else {
            connectedPeripheral = nil
            finish(completion, ["ok": true, "result": ["disconnected": true]])
            return
        }
        let token = UUID()
        pendingDisconnect = DisconnectRequest(peripheral: peripheral, completion: completion, token: token)
        central?.cancelPeripheralConnection(peripheral)

        // Falls CoreBluetooth kein didDisconnect liefert (z. B. bei nie verbundenem Gerät): nach 3 s antworten.
        queue.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self = self, let pd = self.pendingDisconnect, pd.token == token else { return }
            self.pendingDisconnect = nil
            if self.connectedPeripheral === peripheral {
                self.connectedPeripheral = nil
                self.characteristics = [:]
                self.emit(["type": "disconnected", "id": id])
            }
            self.finish(pd.completion, ["ok": true, "result": ["disconnected": true]])
        }
    }

    // MARK: - GATT-Dienst-Erkennung

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard let req = connectRequest, req.peripheral === peripheral else { return }
        if let error = error {
            failConnect(peripheral, message: "GATT-Dienste konnten nicht gelesen werden: \(error.localizedDescription)")
            return
        }
        let services = peripheral.services ?? []
        discoveredServices = services
        if services.isEmpty {
            failConnect(peripheral, message: "Der Roller bietet keinen der erwarteten GATT-Dienste an.")
            return
        }
        for service in services {
            peripheral.discoverCharacteristics(nil, for: service)
        }
    }

    func peripheral(
        _ peripheral: CBPeripheral,
        didDiscoverCharacteristicsFor service: CBService,
        error: Error?
    ) {
        guard let req = connectRequest, req.peripheral === peripheral else { return }
        guard error == nil else { return }
        for characteristic in service.characteristics ?? [] {
            let key = Self.charKey(
                service: (characteristic.service?.uuid.uuidString ?? service.uuid.uuidString),
                characteristic: characteristic.uuid.uuidString
            )
            characteristics[key] = characteristic
        }
        // Fertig, sobald alle Dienste ihre Characteristics gemeldet haben?
        // CoreBluetooth ruft uns für jeden Dienst einzeln auf; `characteristics` ist erst nach dem
        // letzten Aufruf vollständig. Wir prüfen daher, ob noch ein Dienst ohne Ergebnisse wartet.
        for svc in discoveredServices where svc.characteristics == nil {
            return
        }
        finishConnect(req)
    }

    private func finishConnect(_ req: ConnectRequest) {
        connectRequest = nil
        var serviceList: [[String: Any]] = []
        for service in discoveredServices {
            var charList: [[String: Any]] = []
            for characteristic in service.characteristics ?? [] {
                var props: [String: Any] = [:]
                let p = characteristic.properties
                if p.contains(.read) { props["read"] = true }
                if p.contains(.write) { props["write"] = true }
                if p.contains(.writeWithoutResponse) { props["writeWithoutResponse"] = true }
                if p.contains(.notify) { props["notify"] = true }
                if p.contains(.indicate) { props["indicate"] = true }
                charList.append([
                    "uuid": Self.normalizeUUID(characteristic.uuid),
                    "properties": props,
                ])
            }
            serviceList.append([
                "uuid": Self.normalizeUUID(service.uuid),
                "characteristics": charList,
            ])
        }
        finish(req.completion, ["ok": true, "result": ["services": serviceList]])
    }

    // MARK: - Characteristic-Zugriff

    /// CBUUID bzw. UUID-Text auf die vollständige 128-Bit-Form normalisieren
    /// (CoreBluetooth liefert 16-Bit-UUIDs wie "2A00" kurz, JavaScript erwartet die Langform).
    private static func normalizeUUID(_ uuid: CBUUID) -> String {
        return normalizeUUID(uuid.uuidString)
    }

    private static func normalizeUUID(_ text: String) -> String {
        let s = text.uppercased()
        if s.count == 4 { return "0000\(s)-0000-1000-8000-00805f9b34fb".lowercased() }
        if s.count == 8 { return "\(s)-0000-1000-8000-00805f9b34fb".lowercased() }
        return s.lowercased()
    }

    private static func charKey(service: String, characteristic: String) -> String {
        return normalizeUUID(service) + "|" + normalizeUUID(characteristic)
    }

    private func resolveOrFail(
        _ params: [String: Any],
        completion: @escaping Reply
    ) -> (CBPeripheral, CBCharacteristic)? {
        guard let peripheral = connectedPeripheral, peripheral.state == .connected else {
            finish(completion, Self.errorResult("Nicht mit dem Roller verbunden.", "NetworkError"))
            return nil
        }
        guard let service = params["service"] as? String,
              let characteristicUUID = params["characteristic"] as? String,
              let characteristic = characteristics[Self.charKey(service: service, characteristic: characteristicUUID)]
        else {
            finish(completion, Self.errorResult("Characteristic nicht gefunden. Bitte neu verbinden.", "NotFoundError"))
            return nil
        }
        return (peripheral, characteristic)
    }

    private func read(params: [String: Any], completion: @escaping Reply) {
        guard let (peripheral, characteristic) = resolveOrFail(params, completion: completion) else { return }
        let key = Self.charKey(
            service: characteristic.service?.uuid.uuidString ?? "",
            characteristic: characteristic.uuid.uuidString
        )
        guard characteristic.properties.contains(.read) else {
            finish(completion, Self.errorResult("Characteristic unterstützt kein Lesen (0x2A00 o. ä.).", "NotSupportedError"))
            return
        }
        let token = UUID()
        // Falls noch ein alter Lesevorgang auf derselben Characteristic offen ist: abschließen.
        if let old = pendingReads.removeValue(forKey: key) {
            finish(old.completion, Self.errorResult("Lesevorgang abgelöst.", "NetworkError"))
        }
        pendingReads[key] = Pending(completion: completion, charKey: key, token: token)
        peripheral.readValue(for: characteristic)

        queue.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self = self, let pending = self.pendingReads[key], pending.token == token else { return }
            self.pendingReads.removeValue(forKey: key)
            self.finish(pending.completion, Self.errorResult("Zeitüberschreitung beim Lesen der Characteristic.", "NetworkError"))
        }
    }

    private func notify(params: [String: Any], completion: @escaping Reply) {
        guard let (peripheral, characteristic) = resolveOrFail(params, completion: completion) else { return }
        let enabled = (params["enabled"] as? Bool) ?? true
        let key = Self.charKey(
            service: characteristic.service?.uuid.uuidString ?? "",
            characteristic: characteristic.uuid.uuidString
        )
        if !enabled {
            peripheral.setNotifyValue(false, for: characteristic)
            finish(completion, ["ok": true, "result": ["notifying": false]])
            return
        }
        guard characteristic.properties.contains(.notify) || characteristic.properties.contains(.indicate) else {
            finish(completion, Self.errorResult("Characteristic unterstützt keine Benachrichtigungen.", "NotSupportedError"))
            return
        }
        if characteristic.isNotifying {
            finish(completion, ["ok": true, "result": ["notifying": true]])
            return
        }
        let token = UUID()
        if let old = pendingNotifies.removeValue(forKey: key) {
            finish(old.completion, Self.errorResult("Benachrichtigungs-Aktivierung abgelöst.", "NetworkError"))
        }
        pendingNotifies[key] = Pending(completion: completion, charKey: key, token: token)
        peripheral.setNotifyValue(true, for: characteristic)

        queue.asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self = self, let pending = self.pendingNotifies[key], pending.token == token else { return }
            self.pendingNotifies.removeValue(forKey: key)
            self.finish(
                pending.completion,
                Self.errorResult("Benachrichtigungen konnten nicht aktiviert werden (Zeitüberschreitung).", "NotSupportedError")
            )
        }
    }

    private func write(params: [String: Any], completion: @escaping Reply) {
        guard let (peripheral, characteristic) = resolveOrFail(params, completion: completion) else { return }
        guard let dataString = params["data"] as? String, let data = Data(base64Encoded: dataString) else {
            finish(completion, Self.errorResult("Ungültige Sendedaten.", "TypeError"))
            return
        }
        let withResponse = (params["withResponse"] as? Bool) ?? true
        let key = Self.charKey(
            service: characteristic.service?.uuid.uuidString ?? "",
            characteristic: characteristic.uuid.uuidString
        )
        let canWrite = characteristic.properties.contains(.write)
        let canWriteNR = characteristic.properties.contains(.writeWithoutResponse)

        if withResponse {
            guard canWrite else {
                finish(completion, Self.errorResult("Characteristic unterstützt kein Schreiben mit Antwort.", "NotSupportedError"))
                return
            }
            let token = UUID()
            pendingWritesByChar[key] = Pending(completion: completion, charKey: key, token: token)
            pendingWritesByToken[token] = key
            peripheral.writeValue(data, for: characteristic, type: .withResponse)

            queue.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self = self, let pending = self.pendingWritesByChar[key], pending.token == token else { return }
                self.pendingWritesByChar.removeValue(forKey: key)
                self.pendingWritesByToken.removeValue(forKey: token)
                self.finish(pending.completion, Self.errorResult("Zeitüberschreitung beim Schreiben mit Antwort.", "NetworkError"))
            }
            return
        }

        // Ohne Antwort: bevorzugt ohne Response, sonst mit Response (und auf Bestätigung warten).
        if canWriteNR {
            if peripheral.canSendWriteWithoutResponse {
                peripheral.writeValue(data, for: characteristic, type: .withoutResponse)
            } else {
                // CoreBluetooth meldet sich über peripheralIsReadyToSendWriteWithoutResponse.
                queuedWrites.append((data: data, characteristic: characteristic))
            }
            finish(completion, ["ok": true, "result": ["written": true]])
            return
        }
        if canWrite {
            let token = UUID()
            pendingWritesByChar[key] = Pending(completion: completion, charKey: key, token: token)
            pendingWritesByToken[token] = key
            peripheral.writeValue(data, for: characteristic, type: .withResponse)

            queue.asyncAfter(deadline: .now() + 6) { [weak self] in
                guard let self = self, let pending = self.pendingWritesByChar[key], pending.token == token else { return }
                self.pendingWritesByChar.removeValue(forKey: key)
                self.pendingWritesByToken.removeValue(forKey: token)
                self.finish(pending.completion, Self.errorResult("Zeitüberschreitung beim Schreiben.", "NetworkError"))
            }
            return
        }
        finish(completion, Self.errorResult("Characteristic unterstützt kein Schreiben.", "NotSupportedError"))
    }

    func peripheralIsReady(toSendWriteWithoutResponse peripheral: CBPeripheral) {
        while peripheral.canSendWriteWithoutResponse, !queuedWrites.isEmpty {
            let next = queuedWrites.removeFirst()
            peripheral.writeValue(next.data, for: next.characteristic, type: .withoutResponse)
        }
    }

    // MARK: - CBPeripheralDelegate (Werte & Benachrichtigungen)

    private func key(for characteristic: CBCharacteristic) -> String {
        return Self.charKey(
            service: characteristic.service?.uuid.uuidString ?? "",
            characteristic: characteristic.uuid.uuidString
        )
    }

    private func emitUUIDs(_ characteristic: CBCharacteristic, into payload: inout [String: Any]) {
        payload["service"] = Self.normalizeUUID(characteristic.service?.uuid.uuidString ?? "")
        payload["characteristic"] = Self.normalizeUUID(characteristic.uuid)
    }

    func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        let charKey = key(for: characteristic)
        if let error = error {
            if let pending = pendingReads.removeValue(forKey: charKey) {
                finish(pending.completion, Self.errorResult("Lesen fehlgeschlagen: \(error.localizedDescription)", "NetworkError"))
            }
            var errEvent: [String: Any] = ["type": "error", "id": peripheral.identifier.uuidString]
            emitUUIDs(characteristic, into: &errEvent)
            errEvent["message"] = error.localizedDescription
            emit(errEvent)
            return
        }
        guard let value = characteristic.value else { return }

        if let pending = pendingReads.removeValue(forKey: charKey) {
            finish(pending.completion, ["ok": true, "result": ["data": value.base64EncodedString()]])
        }
        if characteristic.isNotifying {
            var valueEvent: [String: Any] = ["type": "value", "id": peripheral.identifier.uuidString]
            emitUUIDs(characteristic, into: &valueEvent)
            valueEvent["data"] = value.base64EncodedString()
            emit(valueEvent)
        }
    }

    func peripheral(
        _ peripheral: CBPeripheral,
        didWriteValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        let charKey = key(for: characteristic)
        guard let pending = pendingWritesByChar.removeValue(forKey: charKey) else { return }
        pendingWritesByToken.removeValue(forKey: pending.token)
        if let error = error {
            finish(pending.completion, Self.errorResult("Schreiben fehlgeschlagen: \(error.localizedDescription)", "NetworkError"))
        } else {
            finish(pending.completion, ["ok": true, "result": ["written": true]])
        }
    }

    func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateNotificationStateFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        let charKey = key(for: characteristic)
        guard let pending = pendingNotifies.removeValue(forKey: charKey) else { return }
        if let error = error {
            finish(
                pending.completion,
                Self.errorResult("Benachrichtigungen konnten nicht aktiviert werden (\(characteristic.uuid.uuidString)): \(error.localizedDescription)", "NotSupportedError")
            )
        } else if characteristic.isNotifying {
            finish(pending.completion, ["ok": true, "result": ["notifying": true]])
        } else {
            finish(
                pending.completion,
                Self.errorResult("Benachrichtigungen wurden nicht aktiviert (\(characteristic.uuid.uuidString)).", "NotSupportedError")
            )
        }
    }

    // MARK: - Aufräumen

    private func failAllPendingCallbacks(message: String) {
        let reads = pendingReads
        pendingReads.removeAll()
        for (_, pending) in reads {
            finish(pending.completion, Self.errorResult(message, "NetworkError"))
        }
        let notifies = pendingNotifies
        pendingNotifies.removeAll()
        for (_, pending) in notifies {
            finish(pending.completion, Self.errorResult(message, "NetworkError"))
        }
        let writes = pendingWritesByChar
        pendingWritesByChar.removeAll()
        pendingWritesByToken.removeAll()
        for (_, pending) in writes {
            finish(pending.completion, Self.errorResult(message, "NetworkError"))
        }
    }

    // MARK: - CBCentralManagerDelegate (Zustand)

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        switch central.state {
        case .poweredOn:
            centralReady = true
            guard wantsScan, let completion = pendingScanStart else { return }
            pendingScanStart = nil
            beginScan(completion: completion)
        case .poweredOff, .unauthorized, .unsupported:
            centralReady = false
            if scanning {
                central.stopScan()
                scanning = false
            }
            let message = stateMessage(central.state)
            let name = stateErrorName(central.state)
            if let pending = pendingScanStart {
                pendingScanStart = nil
                wantsScan = false
                finish(pending, Self.errorResult(message, name))
            }
            if let req = connectRequest {
                connectRequest = nil
                finish(req.completion, Self.errorResult(message, name))
            }
            failAllPendingCallbacks(message: message)
        default:
            break
        }
    }
}
