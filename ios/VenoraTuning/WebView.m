#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>

#import "BluetoothBridge.h"
#import "GeneratedBridgeScript.h"

/// WKWebView, die die gebündelte Web-App (index.html + js/) lädt.
/// Die Web-App bleibt unverändert; Bluetooth läuft über die native Brücke `VTBluetoothBridge`
/// (window.__VENORA_BLUETOOTH__), die per UserScript vor dem Laden injiziert wird.
@interface VTWebViewController : UIViewController <WKNavigationDelegate, WKUIDelegate>
@property (nonatomic, strong) VTBluetoothBridge *bridge;
@property (nonatomic, strong) WKWebView *webView;
@end

@implementation VTWebViewController

+ (UIColor *)backgroundColor {
    return [UIColor colorWithRed:0.027 green:0.035 blue:0.051 alpha:1.0];
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [VTWebViewController backgroundColor];

    self.bridge = [[VTBluetoothBridge alloc] init];

    WKWebViewConfiguration *config = [[WKWebViewConfiguration alloc] init];
    config.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
    config.defaultWebpagePreferences.allowsContentJavaScript = YES;
    config.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    [config.userContentController addScriptMessageHandlerWithReply:self.bridge
                                                      contentWorld:[WKContentWorld pageWorld]
                                                              name:@"venoraBLE"];
    WKUserScript *script = [[WKUserScript alloc] initWithSource:VTBridgeScriptSource
                                                injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                             forMainFrameOnly:YES
                                               inContentWorld:[WKContentWorld pageWorld]];
    [config.userContentController addUserScript:script];

    self.webView = [[WKWebView alloc] initWithFrame:CGRectZero configuration:config];
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    self.webView.opaque = NO;
    self.webView.backgroundColor = [VTWebViewController backgroundColor];
    self.webView.scrollView.backgroundColor = [VTWebViewController backgroundColor];
    self.webView.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    self.webView.allowsBackForwardNavigationGestures = NO;
    self.webView.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:self.webView];
    [NSLayoutConstraint activateConstraints:@[
        [self.webView.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [self.webView.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [self.webView.topAnchor constraintEqualToAnchor:self.view.topAnchor],
        [self.webView.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    ]];

    [self.bridge attachWebView:self.webView];
    [self loadStartPage];
}

- (UIStatusBarStyle)preferredStatusBarStyle {
    return UIStatusBarStyleLightContent;
}

// MARK: - Startseite

- (NSURL *)bundledIndex {
    return [[NSBundle mainBundle] URLForResource:@"index" withExtension:@"html" subdirectory:@"web"];
}

- (void)loadStartPage {
    // Offline-fähig: die komplette Web-App liegt in der App (web/). Kein Server, kein HTTPS nötig.
    NSURL *url = [self bundledIndex];
    if (url) {
        [self.webView loadFileURL:url allowingReadAccessToURL:[url URLByDeletingLastPathComponent]];
        return;
    }
    // Notfall-Fallback (falls das Bundle unvollständig ist): Online-Version laden.
    NSURL *remote = [NSURL URLWithString:@"https://venoratuning.duckdns.org/?app=1"];
    if (remote) {
        NSURLRequest *request = [NSURLRequest requestWithURL:remote
                                                 cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                             timeoutInterval:20];
        [self.webView loadRequest:request];
    }
}

// MARK: - Navigation

- (BOOL)isAllowedLocal:(NSURL *)url {
    if (!url.isFileURL) return NO;
    NSURL *index = [self bundledIndex];
    if (!index) return NO;
    NSString *dir = [[index URLByDeletingLastPathComponent].URLByStandardizingPath.path stringByStandardizingPath];
    NSString *path = [url.URLByStandardizingPath.path stringByStandardizingPath];
    if (!dir || !path) return NO;
    return [path isEqualToString:dir] || [path hasPrefix:[dir stringByAppendingString:@"/"]];
}

- (BOOL)isAllowedRemote:(NSURL *)url {
    if (![[url.scheme lowercaseString] isEqualToString:@"https"]) return NO;
    NSString *host = [url.host lowercaseString];
    return [host isEqualToString:@"venoratuning.duckdns.org"] ||
           [host isEqualToString:@"www.venoratuning.duckdns.org"];
}

- (void)openExternally:(NSURL *)url {
    NSString *scheme = [url.scheme lowercaseString];
    if (!scheme) return;
    if (![scheme isEqualToString:@"http"] &&
        ![scheme isEqualToString:@"https"] &&
        ![scheme isEqualToString:@"mailto"] &&
        ![scheme isEqualToString:@"tel"]) {
        return;
    }
    [[UIApplication sharedApplication] openURL:url options:@{} completionHandler:nil];
}

- (void)webView:(WKWebView *)webView
    decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
                    decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    NSURL *url = navigationAction.request.URL;
    if (!url) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    NSString *scheme = [url.scheme lowercaseString];
    if ([scheme isEqualToString:@"about"] ||
        [scheme isEqualToString:@"data"] ||
        [scheme isEqualToString:@"blob"]) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    if ([self isAllowedLocal:url] || [self isAllowedRemote:url]) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    if (navigationAction.targetFrame == nil || navigationAction.targetFrame.isMainFrame) {
        [self openExternally:url];
    }
    decisionHandler(WKNavigationActionPolicyCancel);
}

- (WKWebView *)webView:(WKWebView *)webView
    createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
               forNavigationAction:(WKNavigationAction *)navigationAction
                    windowFeatures:(WKWindowFeatures *)windowFeatures {
    // Links mit target="_blank": im gleichen WebView laden (interne Ziele) bzw. extern öffnen.
    NSURL *url = navigationAction.request.URL;
    if (url) {
        if ([self isAllowedRemote:url] || [self isAllowedLocal:url]) {
            [webView loadRequest:[NSURLRequest requestWithURL:url]];
        } else {
            [self openExternally:url];
        }
    }
    return nil;
}

@end
