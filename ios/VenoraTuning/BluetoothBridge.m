#import "BluetoothBridge.h"

#import <CoreBluetooth/CoreBluetooth.h>
#import <Security/Security.h>

typedef void (^VTReply)(id _Nullable result, NSString * _Nullable error);

@interface VTPending : NSObject
@property (nonatomic, copy) VTReply completion;
@property (nonatomic, copy) NSString *key;
@property (nonatomic, copy) NSUUID *token;
@end

@implementation VTPending
@end

@interface VTConnectRequest : NSObject
@property (nonatomic, strong) CBPeripheral *peripheral;
@property (nonatomic, copy) VTReply completion;
@property (nonatomic, copy) NSUUID *token;
@end

@implementation VTConnectRequest
@end

@interface VTDisconnectRequest : NSObject
@property (nonatomic, strong) CBPeripheral *peripheral;
@property (nonatomic, copy) VTReply completion;
@property (nonatomic, copy) NSUUID *token;
@end

@implementation VTDisconnectRequest
@end

@interface VTBluetoothBridge () <CBCentralManagerDelegate, CBPeripheralDelegate>

// Zustand – ausschließlich auf `queue`.
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic, weak) WKWebView *webView;

@property (nonatomic, strong) CBCentralManager *central;
@property (nonatomic) BOOL centralReady;

@property (nonatomic) BOOL scanning;
@property (nonatomic) BOOL wantsScan;
@property (nonatomic, copy) NSArray<CBUUID *> *scanServices;
@property (nonatomic, strong) NSMutableDictionary<NSString *, NSDictionary *> *scanResults;
@property (nonatomic, copy) VTReply pendingScanStart;

@property (nonatomic, strong) NSMutableDictionary<NSString *, CBPeripheral *> *peripherals;
@property (nonatomic, strong) VTConnectRequest *connectRequest;
@property (nonatomic, copy) NSArray<CBUUID *> *connectServiceUUIDs;
@property (nonatomic, strong) CBPeripheral *connectedPeripheral;
@property (nonatomic, strong) NSMutableArray<CBService *> *discoveredServices;
@property (nonatomic, strong) NSMutableDictionary<NSString *, CBCharacteristic *> *characteristics;
@property (nonatomic, strong) VTDisconnectRequest *pendingDisconnect;

@property (nonatomic, strong) NSMutableDictionary<NSString *, VTPending *> *pendingReads;
@property (nonatomic, strong) NSMutableDictionary<NSString *, VTPending *> *pendingNotifies;
@property (nonatomic, strong) NSMutableDictionary<NSString *, VTPending *> *pendingWritesByChar;
@property (nonatomic, strong) NSMutableDictionary<NSUUID *, NSString *> *pendingWritesByToken;
@property (nonatomic, strong) NSMutableArray<NSDictionary *> *queuedWrites;

@end

@implementation VTBluetoothBridge

- (instancetype)init {
    self = [super init];
    if (self) {
        _queue = dispatch_queue_create("org.venoratuning.ble", DISPATCH_QUEUE_SERIAL);
        _scanServices = @[];
        _connectServiceUUIDs = @[];
        _scanResults = [NSMutableDictionary dictionary];
        _peripherals = [NSMutableDictionary dictionary];
        _discoveredServices = [NSMutableArray array];
        _characteristics = [NSMutableDictionary dictionary];
        _pendingReads = [NSMutableDictionary dictionary];
        _pendingNotifies = [NSMutableDictionary dictionary];
        _pendingWritesByChar = [NSMutableDictionary dictionary];
        _pendingWritesByToken = [NSMutableDictionary dictionary];
        _queuedWrites = [NSMutableArray array];
    }
    return self;
}

// MARK: - Setup

- (void)attachWebView:(WKWebView *)webView {
    self.webView = webView;
    __weak typeof(self) weakSelf = self;
    dispatch_async(self.queue, ^{
        [weakSelf ensureCentral];
    });
}

- (void)ensureCentral {
    if (self.central) return;
    // Suche mit Duplikaten liefern wir selbst gefiltert aus (RSSI/Name-Änderungen).
    self.central = [[CBCentralManager alloc]
        initWithDelegate:self
                   queue:self.queue
                 options:@{CBCentralManagerOptionShowPowerAlertKey: @YES}];
}

// MARK: - Einstieg von JavaScript

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id _Nullable, NSString * _Nullable))replyHandler {
    VTReply completion = [replyHandler copy];
    NSDictionary *body = [message.body isKindOfClass:[NSDictionary class]] ? message.body : @{};
    NSString *method = [body[@"method"] isKindOfClass:[NSString class]] ? body[@"method"] : @"";
    NSDictionary *params = [body[@"params"] isKindOfClass:[NSDictionary class]] ? body[@"params"] : @{};
    [self handleMethod:method params:params completion:completion];
}

- (void)handleMethod:(NSString *)method params:(NSDictionary *)params completion:(VTReply)completion {
    __weak typeof(self) weakSelf = self;
    dispatch_async(self.queue, ^{
        VTBluetoothBridge *strongSelf = weakSelf;
        if (!strongSelf) {
            dispatch_async(dispatch_get_main_queue(), ^{
                completion(nil, @"Bluetooth-Brücke nicht verfügbar.");
            });
            return;
        }
        [strongSelf ensureCentral];
        if ([method isEqualToString:@"startScan"]) {
            [strongSelf startScan:params completion:completion];
        } else if ([method isEqualToString:@"stopScan"]) {
            [strongSelf stopScanWithCompletion:completion];
        } else if ([method isEqualToString:@"connect"]) {
            [strongSelf connect:params completion:completion];
        } else if ([method isEqualToString:@"disconnect"]) {
            [strongSelf disconnect:params completion:completion];
        } else if ([method isEqualToString:@"read"]) {
            [strongSelf read:params completion:completion];
        } else if ([method isEqualToString:@"write"]) {
            [strongSelf write:params completion:completion];
        } else if ([method isEqualToString:@"notify"]) {
            [strongSelf notify:params completion:completion];
        } else if ([method isEqualToString:@"storageGet"]) {
            [strongSelf storageGet:params completion:completion];
        } else if ([method isEqualToString:@"storageSet"]) {
            [strongSelf storageSet:params completion:completion];
        } else if ([method isEqualToString:@"storageList"]) {
            [strongSelf storageList:params completion:completion];
        } else {
            [strongSelf finishReply:completion
                             result:[VTBluetoothBridge errorResult:
                                 [NSString stringWithFormat:@"Unbekannte Bluetooth-Methode: %@", method]
                                                             name:@"NotSupportedError"]];
        }
    });
}

// MARK: - Keychain-Speicher (überlebt Neuinstallation / SideStore-Update)

static NSString * const VTKeychainService = @"org.venoratuning.app.pairing";

- (void)storageGet:(NSDictionary *)params completion:(VTReply)completion {
    NSString *key = [params[@"key"] isKindOfClass:[NSString class]] ? params[@"key"] : @"";
    if (key.length == 0) {
        [self finishReply:completion result:@{@"ok": @NO, @"error": @{@"message": @"storageGet: key fehlt.", @"name": @"TypeError"}}];
        return;
    }
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: VTKeychainService,
        (__bridge id)kSecAttrAccount: key,
        (__bridge id)kSecReturnData: @YES,
        (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitOne,
    };
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    if (status == errSecItemNotFound) {
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"value": [NSNull null]}}];
        return;
    }
    if (status != errSecSuccess || !result || CFGetTypeID(result) != CFDataGetTypeID()) {
        if (result) CFRelease(result);
        [self finishReply:completion result:[VTBluetoothBridge errorResult:
            [NSString stringWithFormat:@"Keychain lesen fehlgeschlagen (%ld).", (long)status] name:@"NotReadableError"]];
        return;
    }
    NSData *data = (__bridge_transfer NSData *)result;
    NSString *value = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"value": value ?: [NSNull null]}}];
}

- (void)storageSet:(NSDictionary *)params completion:(VTReply)completion {
    NSString *key = [params[@"key"] isKindOfClass:[NSString class]] ? params[@"key"] : @"";
    if (key.length == 0) {
        [self finishReply:completion result:@{@"ok": @NO, @"error": @{@"message": @"storageSet: key fehlt.", @"name": @"TypeError"}}];
        return;
    }
    BOOL remove = [params[@"remove"] isKindOfClass:[NSNumber class]] && [params[@"remove"] boolValue];
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: VTKeychainService,
        (__bridge id)kSecAttrAccount: key,
    };
    if (remove) {
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query);
        if (status != errSecSuccess && status != errSecItemNotFound) {
            [self finishReply:completion result:[VTBluetoothBridge errorResult:
                [NSString stringWithFormat:@"Keychain löschen fehlgeschlagen (%ld).", (long)status] name:@"NotWritableError"]];
            return;
        }
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"saved": @YES}}];
        return;
    }
    NSString *value = [params[@"value"] isKindOfClass:[NSString class]] ? params[@"value"] : @"";
    NSData *data = [value dataUsingEncoding:NSUTF8StringEncoding] ?: [NSData data];
    SecItemDelete((__bridge CFDictionaryRef)query);
    NSMutableDictionary *item = [query mutableCopy];
    item[(__bridge id)kSecValueData] = data;
    item[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
    OSStatus status = SecItemAdd((__bridge CFDictionaryRef)item, NULL);
    if (status != errSecSuccess) {
        [self finishReply:completion result:[VTBluetoothBridge errorResult:
            [NSString stringWithFormat:@"Keychain schreiben fehlgeschlagen (%ld).", (long)status] name:@"NotWritableError"]];
        return;
    }
    [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"saved": @YES}}];
}

- (void)storageList:(NSDictionary *)params completion:(VTReply)completion {
    NSString *prefix = [params[@"prefix"] isKindOfClass:[NSString class]] ? params[@"prefix"] : @"";
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: VTKeychainService,
        (__bridge id)kSecReturnAttributes: @YES,
        (__bridge id)kSecReturnData: @YES,
        (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitAll,
    };
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    NSMutableDictionary *items = [NSMutableDictionary dictionary];
    if (status == errSecSuccess && result && CFGetTypeID(result) == CFArrayGetTypeID()) {
        NSArray *entries = (__bridge_transfer NSArray *)result;
        for (id entry in entries) {
            if (![entry isKindOfClass:[NSDictionary class]]) continue;
            NSString *account = entry[(__bridge id)kSecAttrAccount];
            NSData *data = entry[(__bridge id)kSecValueData];
            if (![account isKindOfClass:[NSString class]] || ![data isKindOfClass:[NSData class]]) continue;
            if (prefix.length > 0 && ![account hasPrefix:prefix]) continue;
            NSString *value = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            if (value) items[account] = value;
        }
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"items": items}}];
        return;
    }
    if (result) CFRelease(result);
    if (status == errSecItemNotFound) {
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"items": items}}];
        return;
    }
    [self finishReply:completion result:[VTBluetoothBridge errorResult:
        [NSString stringWithFormat:@"Keychain auflisten fehlgeschlagen (%ld).", (long)status] name:@"NotReadableError"]];
}

// MARK: - Antworten & Ereignisse

+ (NSDictionary *)errorResult:(NSString *)message name:(NSString *)name {
    return @{@"ok": @NO, @"error": @{@"message": message, @"name": name}};
}

+ (NSDictionary *)errorResult:(NSString *)message {
    return [self errorResult:message name:@"NetworkError"];
}

- (void)finishReply:(VTReply)reply result:(NSDictionary *)result {
    dispatch_async(dispatch_get_main_queue(), ^{
        reply(result, nil);
    });
}

/// Schickt ein Ereignis als JSON-Objekt an `window.__VENORA_BLE_EVENT__`.
- (void)emit:(NSDictionary *)payload {
    if (![NSJSONSerialization isValidJSONObject:payload]) return;
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    if (!data) return;
    NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (!json) return;
    NSString *script = [NSString stringWithFormat:
        @"window.__VENORA_BLE_EVENT__ && window.__VENORA_BLE_EVENT__(%@);", json];
    __weak typeof(self) weakSelf = self;
    dispatch_async(dispatch_get_main_queue(), ^{
        WKWebView *webView = weakSelf.webView;
        if (!webView) return;
        [webView evaluateJavaScript:script completionHandler:nil];
    });
}

- (NSString *)stateMessage:(CBManagerState)state {
    switch (state) {
        case CBManagerStatePoweredOff:
            return @"Bluetooth ist ausgeschaltet. Bitte in den iPhone-Einstellungen aktivieren.";
        case CBManagerStateUnauthorized:
            return @"Bluetooth-Berechtigung fehlt. Bitte in den iOS-Einstellungen unter Datenschutz → Bluetooth erlauben.";
        case CBManagerStateUnsupported:
            return @"Dieses Gerät unterstützt kein Bluetooth LE.";
        case CBManagerStateResetting:
            return @"Bluetooth wird gerade zurückgesetzt. Bitte kurz warten und erneut versuchen.";
        default:
            return @"Bluetooth ist noch nicht bereit. Bitte kurz warten und erneut versuchen.";
    }
}

- (NSString *)stateErrorName:(CBManagerState)state {
    switch (state) {
        case CBManagerStatePoweredOff:
        case CBManagerStateUnauthorized:
            return @"NotAllowedError";
        case CBManagerStateUnsupported:
            return @"NotSupportedError";
        default:
            return @"NetworkError";
    }
}

static NSArray<CBUUID *> *VTParseUUIDs(id input) {
    NSMutableArray<CBUUID *> *out = [NSMutableArray array];
    if (![input isKindOfClass:[NSArray class]]) return out;
    for (id item in (NSArray *)input) {
        if (![item isKindOfClass:[NSString class]]) continue;
        CBUUID *uuid = [CBUUID UUIDWithString:(NSString *)item];
        if (uuid) [out addObject:uuid];
    }
    return out;
}

// MARK: - Suche

- (void)startScan:(NSDictionary *)params completion:(VTReply)completion {
    if (!self.central) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Bluetooth ist nicht verfügbar."
                                                     name:@"NotSupportedError"]];
        return;
    }
    if (self.scanning || self.pendingScanStart != nil) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Es läuft bereits eine Gerätesuche."
                                                     name:@"InvalidStateError"]];
        return;
    }
    self.scanServices = VTParseUUIDs(params[@"services"]);
    self.wantsScan = YES;
    switch (self.central.state) {
        case CBManagerStatePoweredOn:
            self.centralReady = YES;
            [self beginScanWithCompletion:completion];
            break;
        case CBManagerStatePoweredOff:
        case CBManagerStateUnauthorized:
        case CBManagerStateUnsupported:
            self.wantsScan = NO;
            [self finishReply:completion
                       result:[VTBluetoothBridge errorResult:[self stateMessage:self.central.state]
                                                           name:[self stateErrorName:self.central.state]]];
            break;
        default:
            // Kaltstart: Auf die erste Zustandsmeldung warten (Antwort kommt aus centralManagerDidUpdateState).
            self.pendingScanStart = completion;
            break;
    }
}

- (void)beginScanWithCompletion:(VTReply)completion {
    if (!self.central) return;
    [self.scanResults removeAllObjects];
    self.scanning = YES;
    // Bewusst ohne UUID-Filter: E3 / E3 Pro (Werbename z. B. „KickScooter“) tragen die
    // 128-Bit-Service-UUIDs (NUS / Ninebot Custom) nicht zuverlässig im Advertisement.
    // Ein Filter auf diese UUIDs würde den Roller in der iOS-Suche komplett ausblenden.
    [self.central scanForPeripheralsWithServices:nil options:nil];
    [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"scanning": @YES}}];
}

- (void)stopScanWithCompletion:(VTReply)completion {
    self.wantsScan = NO;
    if (self.pendingScanStart != nil) {
        VTReply pending = self.pendingScanStart;
        self.pendingScanStart = nil;
        [self finishReply:pending
                   result:[VTBluetoothBridge errorResult:@"Gerätesuche abgebrochen."
                                                     name:@"NotFoundError"]];
    }
    if (self.scanning) {
        [self.central stopScan];
        self.scanning = NO;
    }
    [self.scanResults removeAllObjects];
    [self finishReply:completion result:@{@"ok": @YES}];
}

- (void)centralManager:(CBCentralManager *)central
 didDiscoverPeripheral:(CBPeripheral *)peripheral
     advertisementData:(NSDictionary<NSString *, id> *)advertisementData
                  RSSI:(NSNumber *)RSSI {
    if (!self.scanning) return;
    NSString *identifier = peripheral.identifier.UUIDString;
    if (!self.peripherals[identifier]) {
        self.peripherals[identifier] = peripheral;
        peripheral.delegate = self;
    }
    id rawAdvName = advertisementData[CBAdvertisementDataLocalNameKey];
    NSString *advName = [rawAdvName isKindOfClass:[NSString class]]
        ? [(NSString *)rawAdvName stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]]
        : nil;
    NSString *name = advName.length > 0 ? advName : (peripheral.name ?: @"");
    NSInteger rssi = RSSI.integerValue;

    NSDictionary *existing = self.scanResults[identifier];
    if (existing &&
        [existing[@"name"] isEqualToString:name] &&
        labs([existing[@"rssi"] integerValue] - rssi) < 4) {
        return;
    }
    self.scanResults[identifier] = @{@"name": name, @"rssi": @(rssi)};
    NSMutableArray *devices = [NSMutableArray array];
    for (NSString *key in self.scanResults) {
        NSDictionary *value = self.scanResults[key];
        [devices addObject:@{@"id": key, @"name": value[@"name"], @"rssi": value[@"rssi"]}];
    }
    [self emit:@{@"type": @"scan", @"devices": devices}];
}

// MARK: - Verbinden / Trennen

- (void)connect:(NSDictionary *)params completion:(VTReply)completion {
    if (!self.central) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Bluetooth ist nicht verfügbar."
                                                     name:@"NotSupportedError"]];
        return;
    }
    if (self.central.state != CBManagerStatePoweredOn) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:[self stateMessage:self.central.state]
                                                       name:[self stateErrorName:self.central.state]]];
        return;
    }
    NSString *identifier = [params[@"id"] isKindOfClass:[NSString class]] ? params[@"id"] : nil;
    CBPeripheral *peripheral = identifier ? self.peripherals[identifier] : nil;
    if (!peripheral) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Gerät nicht gefunden. Bitte erneut suchen."
                                                     name:@"NotFoundError"]];
        return;
    }
    if (self.connectRequest) {
        VTConnectRequest *running = self.connectRequest;
        [self finishReply:running.completion
                   result:[VTBluetoothBridge errorResult:@"Es läuft bereits ein Verbindungsaufbau."
                                                     name:@"InvalidStateError"]];
        self.connectRequest = nil;
    }
    if (self.scanning) {
        [self.central stopScan];
        self.scanning = NO;
    }
    self.wantsScan = NO;
    self.connectServiceUUIDs = VTParseUUIDs(params[@"services"]);
    peripheral.delegate = self;
    NSUUID *token = [NSUUID UUID];
    VTConnectRequest *request = [[VTConnectRequest alloc] init];
    request.peripheral = peripheral;
    request.completion = completion;
    request.token = token;
    self.connectRequest = request;
    [self.central connectPeripheral:peripheral options:nil];

    // Sicherheits-Timeout: 12 Sekunden
    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(12 * NSEC_PER_SEC)), self.queue, ^{
        VTBluetoothBridge *strongSelf = weakSelf;
        if (!strongSelf) return;
        VTConnectRequest *req = strongSelf.connectRequest;
        if (!req || ![req.token isEqual:token]) return;
        strongSelf.connectRequest = nil;
        [strongSelf.central cancelPeripheralConnection:req.peripheral];
        [strongSelf finishReply:req.completion
                         result:[VTBluetoothBridge errorResult:
                             @"Zeitüberschreitung beim Verbinden mit dem Roller. Ist er eingeschaltet und in Reichweite?"
                                                             name:@"NetworkError"]];
    });
}

- (void)centralManager:(CBCentralManager *)central didConnectPeripheral:(CBPeripheral *)peripheral {
    VTConnectRequest *request = self.connectRequest;
    if (!request || request.peripheral != peripheral) {
        [central cancelPeripheralConnection:peripheral];
        return;
    }
    self.connectedPeripheral = peripheral;
    [self.discoveredServices removeAllObjects];
    [self.characteristics removeAllObjects];
    peripheral.delegate = self;
    // Alle Dienste entdecken und die Auswahl der Protokoll-Endpunkte der JS-Schicht überlassen.
    // So werden auch Roller erkannt, deren Dienst-UUIDs nicht in optionalServices stehen.
    [peripheral discoverServices:nil];
}

- (void)centralManager:(CBCentralManager *)central
 didFailToConnectPeripheral:(CBPeripheral *)peripheral
                  error:(NSError *)error {
    NSString *text = error ? error.localizedDescription : @"unbekannter Fehler";
    [self failConnect:peripheral
              message:[NSString stringWithFormat:@"Verbindung zum Roller fehlgeschlagen: %@", text]];
}

- (void)centralManager:(CBCentralManager *)central
 didDisconnectPeripheral:(CBPeripheral *)peripheral
                  error:(NSError *)error {
    NSString *identifier = peripheral.identifier.UUIDString;

    if (self.connectRequest && self.connectRequest.peripheral == peripheral) {
        VTConnectRequest *pending = self.connectRequest;
        self.connectRequest = nil;
        NSString *detail = error ? error.localizedDescription : @"getrennt";
        [self finishReply:pending.completion
                   result:[VTBluetoothBridge errorResult:
                       [NSString stringWithFormat:@"Verbindung zum Roller wurde unterbrochen: %@.", detail]
                                                       name:@"NetworkError"]];
    }
    if (self.pendingDisconnect && self.pendingDisconnect.peripheral == peripheral) {
        VTDisconnectRequest *pending = self.pendingDisconnect;
        self.pendingDisconnect = nil;
        [self finishReply:pending.completion
                   result:@{@"ok": @YES, @"result": @{@"disconnected": @YES}}];
    }
    if (self.connectedPeripheral == peripheral) {
        self.connectedPeripheral = nil;
        [self.discoveredServices removeAllObjects];
        [self.characteristics removeAllObjects];
        [self.queuedWrites removeAllObjects];
        [self emit:@{@"type": @"disconnected", @"id": identifier}];
    }
    [self failAllPendingCallbacksWithMessage:@"Verbindung zum Roller getrennt."];
}

- (void)failConnect:(CBPeripheral *)peripheral message:(NSString *)message {
    if (!self.connectRequest || self.connectRequest.peripheral != peripheral) return;
    VTConnectRequest *request = self.connectRequest;
    self.connectRequest = nil;
    [self.central cancelPeripheralConnection:peripheral];
    [self finishReply:request.completion
               result:[VTBluetoothBridge errorResult:message name:@"NetworkError"]];
}

- (void)disconnect:(NSDictionary *)params completion:(VTReply)completion {
    NSString *identifier = [params[@"id"] isKindOfClass:[NSString class]] ? params[@"id"] : nil;
    CBPeripheral *peripheral = identifier ? self.peripherals[identifier] : nil;
    if (!peripheral) {
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"disconnected": @YES}}];
        return;
    }
    if (self.connectRequest && self.connectRequest.peripheral == peripheral) {
        VTConnectRequest *request = self.connectRequest;
        self.connectRequest = nil;
        [self finishReply:request.completion
                   result:[VTBluetoothBridge errorResult:@"Verbindung abgebrochen."
                                                     name:@"NetworkError"]];
    }
    if (self.pendingDisconnect) {
        VTDisconnectRequest *old = self.pendingDisconnect;
        self.pendingDisconnect = nil;
        [self finishReply:old.completion
                   result:@{@"ok": @YES, @"result": @{@"disconnected": @YES}}];
    }
    if (peripheral.state == CBPeripheralStateDisconnected && self.connectedPeripheral != peripheral) {
        self.connectedPeripheral = nil;
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"disconnected": @YES}}];
        return;
    }
    NSUUID *token = [NSUUID UUID];
    VTDisconnectRequest *request = [[VTDisconnectRequest alloc] init];
    request.peripheral = peripheral;
    request.completion = completion;
    request.token = token;
    self.pendingDisconnect = request;
    [self.central cancelPeripheralConnection:peripheral];

    // Falls CoreBluetooth kein didDisconnect liefert (z. B. bei nie verbundenem Gerät): nach 3 s antworten.
    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC)), self.queue, ^{
        VTBluetoothBridge *strongSelf = weakSelf;
        if (!strongSelf) return;
        VTDisconnectRequest *pending = strongSelf.pendingDisconnect;
        if (!pending || ![pending.token isEqual:token]) return;
        strongSelf.pendingDisconnect = nil;
        if (strongSelf.connectedPeripheral == peripheral) {
            strongSelf.connectedPeripheral = nil;
            [strongSelf.characteristics removeAllObjects];
            [strongSelf emit:@{@"type": @"disconnected", @"id": identifier}];
        }
        [strongSelf finishReply:pending.completion
                         result:@{@"ok": @YES, @"result": @{@"disconnected": @YES}}];
    });
}

// MARK: - GATT-Dienst-Erkennung

- (void)peripheral:(CBPeripheral *)peripheral didDiscoverServices:(NSError *)error {
    if (!self.connectRequest || self.connectRequest.peripheral != peripheral) return;
    if (error) {
        [self failConnect:peripheral
                  message:[NSString stringWithFormat:@"GATT-Dienste konnten nicht gelesen werden: %@",
                           error.localizedDescription]];
        return;
    }
    NSArray<CBService *> *services = peripheral.services ?: @[];
    [self.discoveredServices setArray:services];
    if (services.count == 0) {
        [self failConnect:peripheral message:@"Der Roller bietet keine GATT-Dienste an."];
        return;
    }
    for (CBService *service in services) {
        [peripheral discoverCharacteristics:nil forService:service];
    }
}

- (void)peripheral:(CBPeripheral *)peripheral
 didDiscoverCharacteristicsForService:(CBService *)service
                                error:(NSError *)error {
    if (!self.connectRequest || self.connectRequest.peripheral != peripheral) return;
    if (error) return;
    for (CBCharacteristic *characteristic in service.characteristics ?: @[]) {
        NSString *serviceUUID = characteristic.service.UUID.UUIDString ?: service.UUID.UUIDString;
        NSString *key = [VTBluetoothBridge charKeyWithService:serviceUUID
                                               characteristic:characteristic.UUID.UUIDString];
        self.characteristics[key] = characteristic;
    }
    // CoreBluetooth ruft uns für jeden Dienst einzeln auf; `characteristics` ist erst nach dem
    // letzten Aufruf vollständig. Wir prüfen daher, ob noch ein Dienst ohne Ergebnisse wartet.
    for (CBService *svc in self.discoveredServices) {
        if (svc.characteristics == nil) return;
    }
    [self finishConnect:self.connectRequest];
}

- (void)finishConnect:(VTConnectRequest *)request {
    self.connectRequest = nil;
    NSMutableArray *serviceList = [NSMutableArray array];
    for (CBService *service in self.discoveredServices) {
        NSMutableArray *charList = [NSMutableArray array];
        for (CBCharacteristic *characteristic in service.characteristics ?: @[]) {
            NSMutableDictionary *props = [NSMutableDictionary dictionary];
            CBCharacteristicProperties p = characteristic.properties;
            if (p & CBCharacteristicPropertyRead) props[@"read"] = @YES;
            if (p & CBCharacteristicPropertyWrite) props[@"write"] = @YES;
            if (p & CBCharacteristicPropertyWriteWithoutResponse) props[@"writeWithoutResponse"] = @YES;
            if (p & CBCharacteristicPropertyNotify) props[@"notify"] = @YES;
            if (p & CBCharacteristicPropertyIndicate) props[@"indicate"] = @YES;
            [charList addObject:@{
                @"uuid": [VTBluetoothBridge normalizeUUID:characteristic.UUID.UUIDString],
                @"properties": props,
            }];
        }
        [serviceList addObject:@{
            @"uuid": [VTBluetoothBridge normalizeUUID:service.UUID.UUIDString],
            @"characteristics": charList,
        }];
    }
    [self finishReply:request.completion
               result:@{@"ok": @YES, @"result": @{@"services": serviceList}}];
}

// MARK: - Characteristic-Zugriff

/// CBUUID bzw. UUID-Text auf die vollständige 128-Bit-Form normalisieren
/// (CoreBluetooth liefert 16-Bit-UUIDs wie "2A00" kurz, JavaScript erwartet die Langform).
+ (NSString *)normalizeUUID:(NSString *)text {
    NSString *s = [text uppercaseString];
    if (s.length == 4) {
        return [[NSString stringWithFormat:@"0000%@-0000-1000-8000-00805f9b34fb", s] lowercaseString];
    }
    if (s.length == 8) {
        return [[NSString stringWithFormat:@"%@-0000-1000-8000-00805f9b34fb", s] lowercaseString];
    }
    return [s lowercaseString];
}

+ (NSString *)charKeyWithService:(NSString *)service characteristic:(NSString *)characteristic {
    return [NSString stringWithFormat:@"%@|%@",
            [self normalizeUUID:service], [self normalizeUUID:characteristic]];
}

- (NSString *)charKeyForCharacteristic:(CBCharacteristic *)characteristic {
    NSString *serviceUUID = characteristic.service ? characteristic.service.UUID.UUIDString : @"";
    return [VTBluetoothBridge charKeyWithService:serviceUUID
                                  characteristic:characteristic.UUID.UUIDString];
}

- (BOOL)resolveParams:(NSDictionary *)params
           completion:(VTReply)completion
           peripheral:(CBPeripheral * _Nullable * _Nullable)outPeripheral
       characteristic:(CBCharacteristic * _Nullable * _Nullable)outCharacteristic {
    if (!self.connectedPeripheral || self.connectedPeripheral.state != CBPeripheralStateConnected) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Nicht mit dem Roller verbunden."
                                                     name:@"NetworkError"]];
        return NO;
    }
    NSString *service = [params[@"service"] isKindOfClass:[NSString class]] ? params[@"service"] : nil;
    NSString *characteristicUUID = [params[@"characteristic"] isKindOfClass:[NSString class]]
        ? params[@"characteristic"] : nil;
    CBCharacteristic *characteristic = nil;
    if (service && characteristicUUID) {
        characteristic = self.characteristics[[VTBluetoothBridge charKeyWithService:service
                                                                     characteristic:characteristicUUID]];
    }
    if (!characteristic) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Characteristic nicht gefunden. Bitte neu verbinden."
                                                     name:@"NotFoundError"]];
        return NO;
    }
    if (outPeripheral) *outPeripheral = self.connectedPeripheral;
    if (outCharacteristic) *outCharacteristic = characteristic;
    return YES;
}

- (void)read:(NSDictionary *)params completion:(VTReply)completion {
    CBPeripheral *peripheral = nil;
    CBCharacteristic *characteristic = nil;
    if (![self resolveParams:params
                  completion:completion
                  peripheral:&peripheral
              characteristic:&characteristic]) {
        return;
    }
    NSString *key = [self charKeyForCharacteristic:characteristic];
    if (!(characteristic.properties & CBCharacteristicPropertyRead)) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Characteristic unterstützt kein Lesen (0x2A00 o. ä.)."
                                                     name:@"NotSupportedError"]];
        return;
    }
    NSUUID *token = [NSUUID UUID];
    // Falls noch ein alter Lesevorgang auf derselben Characteristic offen ist: abschließen.
    VTPending *old = self.pendingReads[key];
    if (old) {
        [self.pendingReads removeObjectForKey:key];
        [self finishReply:old.completion
                   result:[VTBluetoothBridge errorResult:@"Lesevorgang abgelöst." name:@"NetworkError"]];
    }
    VTPending *pending = [[VTPending alloc] init];
    pending.completion = completion;
    pending.key = key;
    pending.token = token;
    self.pendingReads[key] = pending;
    [peripheral readValueForCharacteristic:characteristic];

    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)), self.queue, ^{
        VTBluetoothBridge *strongSelf = weakSelf;
        if (!strongSelf) return;
        VTPending *current = strongSelf.pendingReads[key];
        if (!current || ![current.token isEqual:token]) return;
        [strongSelf.pendingReads removeObjectForKey:key];
        [strongSelf finishReply:current.completion
                         result:[VTBluetoothBridge errorResult:@"Zeitüberschreitung beim Lesen der Characteristic."
                                                             name:@"NetworkError"]];
    });
}

- (void)notify:(NSDictionary *)params completion:(VTReply)completion {
    CBPeripheral *peripheral = nil;
    CBCharacteristic *characteristic = nil;
    if (![self resolveParams:params
                  completion:completion
                  peripheral:&peripheral
              characteristic:&characteristic]) {
        return;
    }
    BOOL enabled = params[@"enabled"] ? [params[@"enabled"] boolValue] : YES;
    NSString *key = [self charKeyForCharacteristic:characteristic];
    if (!enabled) {
        [peripheral setNotifyValue:NO forCharacteristic:characteristic];
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"notifying": @NO}}];
        return;
    }
    if (!(characteristic.properties & (CBCharacteristicPropertyNotify | CBCharacteristicPropertyIndicate))) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Characteristic unterstützt keine Benachrichtigungen."
                                                     name:@"NotSupportedError"]];
        return;
    }
    if (characteristic.isNotifying) {
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"notifying": @YES}}];
        return;
    }
    NSUUID *token = [NSUUID UUID];
    VTPending *old = self.pendingNotifies[key];
    if (old) {
        [self finishReply:old.completion
                   result:[VTBluetoothBridge errorResult:@"Benachrichtigungs-Aktivierung abgelöst."
                                                     name:@"NetworkError"]];
    }
    VTPending *pending = [[VTPending alloc] init];
    pending.completion = completion;
    pending.key = key;
    pending.token = token;
    self.pendingNotifies[key] = pending;
    [peripheral setNotifyValue:YES forCharacteristic:characteristic];

    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)), self.queue, ^{
        VTBluetoothBridge *strongSelf = weakSelf;
        if (!strongSelf) return;
        VTPending *current = strongSelf.pendingNotifies[key];
        if (!current || ![current.token isEqual:token]) return;
        [strongSelf.pendingNotifies removeObjectForKey:key];
        [strongSelf finishReply:current.completion
                         result:[VTBluetoothBridge errorResult:
                             @"Benachrichtigungen konnten nicht aktiviert werden (Zeitüberschreitung)."
                                                             name:@"NotSupportedError"]];
    });
}

- (void)write:(NSDictionary *)params completion:(VTReply)completion {
    CBPeripheral *peripheral = nil;
    CBCharacteristic *characteristic = nil;
    if (![self resolveParams:params
                  completion:completion
                  peripheral:&peripheral
              characteristic:&characteristic]) {
        return;
    }
    NSString *dataString = [params[@"data"] isKindOfClass:[NSString class]] ? params[@"data"] : nil;
    NSData *data = dataString ? [[NSData alloc] initWithBase64EncodedString:dataString options:0] : nil;
    if (!data) {
        [self finishReply:completion
                   result:[VTBluetoothBridge errorResult:@"Ungültige Sendedaten." name:@"TypeError"]];
        return;
    }
    BOOL withResponse = params[@"withResponse"] ? [params[@"withResponse"] boolValue] : YES;
    NSString *key = [self charKeyForCharacteristic:characteristic];
    BOOL canWrite = (characteristic.properties & CBCharacteristicPropertyWrite) != 0;
    BOOL canWriteNR = (characteristic.properties & CBCharacteristicPropertyWriteWithoutResponse) != 0;

    if (withResponse) {
        if (!canWrite) {
            [self finishReply:completion
                       result:[VTBluetoothBridge errorResult:@"Characteristic unterstützt kein Schreiben mit Antwort."
                                                         name:@"NotSupportedError"]];
            return;
        }
        [self writeWithResponse:data peripheral:peripheral characteristic:characteristic key:key completion:completion];
        return;
    }

    // Ohne Antwort: bevorzugt ohne Response, sonst mit Response (und auf Bestätigung warten).
    if (canWriteNR) {
        if (peripheral.canSendWriteWithoutResponse) {
            [peripheral writeValue:data
                forCharacteristic:characteristic
                             type:CBCharacteristicWriteWithoutResponse];
        } else {
            // CoreBluetooth meldet sich über peripheralIsReadyToSendWriteWithoutResponse.
            [self.queuedWrites addObject:@{@"data": data, @"characteristic": characteristic}];
        }
        [self finishReply:completion result:@{@"ok": @YES, @"result": @{@"written": @YES}}];
        return;
    }
    if (canWrite) {
        [self writeWithResponse:data peripheral:peripheral characteristic:characteristic key:key completion:completion];
        return;
    }
    [self finishReply:completion
               result:[VTBluetoothBridge errorResult:@"Characteristic unterstützt kein Schreiben."
                                                 name:@"NotSupportedError"]];
}

- (void)writeWithResponse:(NSData *)data
               peripheral:(CBPeripheral *)peripheral
           characteristic:(CBCharacteristic *)characteristic
                      key:(NSString *)key
               completion:(VTReply)completion {
    NSUUID *token = [NSUUID UUID];
    VTPending *pending = [[VTPending alloc] init];
    pending.completion = completion;
    pending.key = key;
    pending.token = token;
    self.pendingWritesByChar[key] = pending;
    self.pendingWritesByToken[token] = key;
    [peripheral writeValue:data forCharacteristic:characteristic type:CBCharacteristicWriteWithResponse];

    __weak typeof(self) weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(6 * NSEC_PER_SEC)), self.queue, ^{
        VTBluetoothBridge *strongSelf = weakSelf;
        if (!strongSelf) return;
        VTPending *current = strongSelf.pendingWritesByChar[key];
        if (!current || ![current.token isEqual:token]) return;
        [strongSelf.pendingWritesByChar removeObjectForKey:key];
        [strongSelf.pendingWritesByToken removeObjectForKey:token];
        [strongSelf finishReply:current.completion
                         result:[VTBluetoothBridge errorResult:@"Zeitüberschreitung beim Schreiben mit Antwort."
                                                             name:@"NetworkError"]];
    });
}

- (void)peripheralIsReadyToSendWriteWithoutResponse:(CBPeripheral *)peripheral {
    while (peripheral.canSendWriteWithoutResponse && self.queuedWrites.count > 0) {
        NSDictionary *next = self.queuedWrites.firstObject;
        [self.queuedWrites removeObjectAtIndex:0];
        [peripheral writeValue:next[@"data"]
            forCharacteristic:next[@"characteristic"]
                         type:CBCharacteristicWriteWithoutResponse];
    }
}

// MARK: - CBPeripheralDelegate (Werte & Benachrichtigungen)

- (void)emitUUIDsForCharacteristic:(CBCharacteristic *)characteristic payload:(NSMutableDictionary *)payload {
    NSString *serviceUUID = characteristic.service ? characteristic.service.UUID.UUIDString : @"";
    payload[@"service"] = [VTBluetoothBridge normalizeUUID:serviceUUID];
    payload[@"characteristic"] = [VTBluetoothBridge normalizeUUID:characteristic.UUID.UUIDString];
}

- (void)peripheral:(CBPeripheral *)peripheral
 didUpdateValueForCharacteristic:(CBCharacteristic *)characteristic
                           error:(NSError *)error {
    NSString *charKey = [self charKeyForCharacteristic:characteristic];
    if (error) {
        VTPending *pending = self.pendingReads[charKey];
        if (pending) {
            [self.pendingReads removeObjectForKey:charKey];
            [self finishReply:pending.completion
                       result:[VTBluetoothBridge errorResult:
                           [NSString stringWithFormat:@"Lesen fehlgeschlagen: %@", error.localizedDescription]
                                                           name:@"NetworkError"]];
        }
        NSMutableDictionary *errEvent = [NSMutableDictionary dictionaryWithDictionary:@{
            @"type": @"error",
            @"id": peripheral.identifier.UUIDString,
            @"message": error.localizedDescription ?: @"Unbekannter Fehler",
        }];
        [self emitUUIDsForCharacteristic:characteristic payload:errEvent];
        [self emit:errEvent];
        return;
    }
    NSData *value = characteristic.value;
    if (!value) return;

    VTPending *pending = self.pendingReads[charKey];
    if (pending) {
        [self.pendingReads removeObjectForKey:charKey];
        [self finishReply:pending.completion
                   result:@{@"ok": @YES, @"result": @{@"data": [value base64EncodedStringWithOptions:0]}}];
    }
    if (characteristic.isNotifying) {
        NSMutableDictionary *valueEvent = [NSMutableDictionary dictionaryWithDictionary:@{
            @"type": @"value",
            @"id": peripheral.identifier.UUIDString,
            @"data": [value base64EncodedStringWithOptions:0],
        }];
        [self emitUUIDsForCharacteristic:characteristic payload:valueEvent];
        [self emit:valueEvent];
    }
}

- (void)peripheral:(CBPeripheral *)peripheral
 didWriteValueForCharacteristic:(CBCharacteristic *)characteristic
                           error:(NSError *)error {
    NSString *charKey = [self charKeyForCharacteristic:characteristic];
    VTPending *pending = self.pendingWritesByChar[charKey];
    if (!pending) return;
    [self.pendingWritesByChar removeObjectForKey:charKey];
    [self.pendingWritesByToken removeObjectForKey:pending.token];
    if (error) {
        [self finishReply:pending.completion
                   result:[VTBluetoothBridge errorResult:
                       [NSString stringWithFormat:@"Schreiben fehlgeschlagen: %@", error.localizedDescription]
                                                       name:@"NetworkError"]];
    } else {
        [self finishReply:pending.completion result:@{@"ok": @YES, @"result": @{@"written": @YES}}];
    }
}

- (void)peripheral:(CBPeripheral *)peripheral
 didUpdateNotificationStateForCharacteristic:(CBCharacteristic *)characteristic
                                       error:(NSError *)error {
    NSString *charKey = [self charKeyForCharacteristic:characteristic];
    VTPending *pending = self.pendingNotifies[charKey];
    if (!pending) return;
    [self.pendingNotifies removeObjectForKey:charKey];
    if (error) {
        [self finishReply:pending.completion
                   result:[VTBluetoothBridge errorResult:
                       [NSString stringWithFormat:@"Benachrichtigungen konnten nicht aktiviert werden (%@): %@",
                        characteristic.UUID.UUIDString, error.localizedDescription]
                                                       name:@"NotSupportedError"]];
    } else if (characteristic.isNotifying) {
        [self finishReply:pending.completion result:@{@"ok": @YES, @"result": @{@"notifying": @YES}}];
    } else {
        [self finishReply:pending.completion
                   result:[VTBluetoothBridge errorResult:
                       [NSString stringWithFormat:@"Benachrichtigungen wurden nicht aktiviert (%@).",
                        characteristic.UUID.UUIDString]
                                                       name:@"NotSupportedError"]];
    }
}

// MARK: - Aufräumen

- (void)failAllPendingCallbacksWithMessage:(NSString *)message {
    NSDictionary<NSString *, VTPending *> *reads = [self.pendingReads copy];
    [self.pendingReads removeAllObjects];
    for (VTPending *pending in reads.allValues) {
        [self finishReply:pending.completion
                   result:[VTBluetoothBridge errorResult:message name:@"NetworkError"]];
    }
    NSDictionary<NSString *, VTPending *> *notifies = [self.pendingNotifies copy];
    [self.pendingNotifies removeAllObjects];
    for (VTPending *pending in notifies.allValues) {
        [self finishReply:pending.completion
                   result:[VTBluetoothBridge errorResult:message name:@"NetworkError"]];
    }
    NSDictionary<NSString *, VTPending *> *writes = [self.pendingWritesByChar copy];
    [self.pendingWritesByChar removeAllObjects];
    [self.pendingWritesByToken removeAllObjects];
    for (VTPending *pending in writes.allValues) {
        [self finishReply:pending.completion
                   result:[VTBluetoothBridge errorResult:message name:@"NetworkError"]];
    }
}

// MARK: - CBCentralManagerDelegate (Zustand)

- (void)centralManagerDidUpdateState:(CBCentralManager *)central {
    switch (central.state) {
        case CBManagerStatePoweredOn: {
            self.centralReady = YES;
            if (self.wantsScan && self.pendingScanStart != nil) {
                VTReply completion = self.pendingScanStart;
                self.pendingScanStart = nil;
                [self beginScanWithCompletion:completion];
            }
            break;
        }
        case CBManagerStatePoweredOff:
        case CBManagerStateUnauthorized:
        case CBManagerStateUnsupported: {
            self.centralReady = NO;
            if (self.scanning) {
                [central stopScan];
                self.scanning = NO;
            }
            NSString *message = [self stateMessage:central.state];
            NSString *name = [self stateErrorName:central.state];
            if (self.pendingScanStart != nil) {
                VTReply pending = self.pendingScanStart;
                self.pendingScanStart = nil;
                self.wantsScan = NO;
                [self finishReply:pending result:[VTBluetoothBridge errorResult:message name:name]];
            }
            if (self.connectRequest) {
                VTConnectRequest *request = self.connectRequest;
                self.connectRequest = nil;
                [self finishReply:request.completion
                           result:[VTBluetoothBridge errorResult:message name:name]];
            }
            [self failAllPendingCallbacksWithMessage:message];
            break;
        }
        default:
            break;
    }
}

@end
