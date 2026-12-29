#import <Foundation/Foundation.h>
#import <WebKit/WebKit.h>

NS_ASSUME_NONNULL_BEGIN

/// Native CoreBluetooth-Brücke für die in der WKWebView laufende Web-App.
/// Sie wird als Message-Handler "venoraBLE" registriert (siehe bridge.js).
@interface VTBluetoothBridge : NSObject <WKScriptMessageHandlerWithReply>

/// Verbindet die Brücke mit der WebView, an die Ereignisse geschickt werden.
- (void)attachWebView:(WKWebView *)webView;

@end

NS_ASSUME_NONNULL_END
