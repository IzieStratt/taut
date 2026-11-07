// Native Liquid Glass for Taut Desktop: makes an Electron window see-through and puts panes of NSGlassEffectView behind its page, macOS 26+
//
// setGlass(windowHandle, layer) shows `layer`, or puts the window back as it was when `layer` is null.
//   layer = { panes: pane[], scale?, keepActive? }, panes bottom to top
//   pane = { insets: [top, right, bottom, left], radius?, hole?: { insets, radius? },
//            style?: 'regular' | 'clear', variant?, tint?: [r,g,b,a], under?: [r,g,b,a], appearance?: 'light' | 'dark' }
// Insets are page pixels from the window's edges (times `scale`), so a pane follows the window as it resizes
// with no help from the page. `hole` cuts a rounded rectangle out of the pane, also inset from the window.
// `appearance` picks the light or dark glass material for that pane, the window's when missing.
// `under` is a color drawn under the glass, which the glass then refracts. `variant` is NSGlassEffectView's
// private `_variant`, skipped when it's missing. `keepActive` keeps the glass's focused look while the window
// isn't focused, where it would otherwise draw flat and untinted (it uses AppKit's private `_hasActiveAppearance`).

#include <node_api.h>
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/message.h>
#import <objc/runtime.h>
#include <map>

static const void* kGlassStateKey = &kGlassStateKey;

static const void* kKeepActiveKey = &kKeepActiveKey;
/** `_hasActiveAppearance` as each window class had it */
static std::map<Method, IMP> gHasActiveAppearance;

static BOOL TautHasActiveAppearance(id self, SEL _cmd) {
  if ([objc_getAssociatedObject(self, kKeepActiveKey) boolValue]) return YES;
  IMP original = gHasActiveAppearance[class_getInstanceMethod(object_getClass(self), _cmd)];
  return ((BOOL (*)(id, SEL))original)(self, _cmd);
}

// glass only keeps its tint and depth while its window has the active appearance, which AppKit decides
// from focus, so a window with keepActive answers yes (window buttons included) while focus itself is untouched
static void KeepActive(NSWindow* window, BOOL keep) {
  SEL selector = NSSelectorFromString(@"_hasActiveAppearance");
  Method method = class_getInstanceMethod(object_getClass(window), selector);
  if (!method) return;
  if (!gHasActiveAppearance.count(method))
    gHasActiveAppearance[method] = method_setImplementation(method, (IMP)TautHasActiveAppearance);
  if ([objc_getAssociatedObject(window, kKeepActiveKey) boolValue] == keep) return;
  objc_setAssociatedObject(window, kKeepActiveKey, @(keep), OBJC_ASSOCIATION_RETAIN);
  SEL refresh = NSSelectorFromString(@"_sendForcedWindowChangedKeyState");
  if ([window respondsToSelector:refresh]) ((void (*)(id, SEL))objc_msgSend)(window, refresh);
}

/** one pane of glass and the color under it, pinned to the window's edges and clipped to its shape */
@interface TautPaneView : NSView
@property NSEdgeInsets insets;
@property CGFloat radius;
@property BOOL hasHole;
@property NSEdgeInsets holeInsets;
@property CGFloat holeRadius;
@property(strong) NSView* under;
@property(strong) NSView* glass;
@end

@implementation TautPaneView
- (NSView*)hitTest:(NSPoint)point {
  return nil;
}

// autoresizing changes the frame without always asking for layout, so the mask follows the size directly
- (void)setFrameSize:(NSSize)size {
  [super setFrameSize:size];
  [self updateMask];
}

- (void)layout {
  [super layout];
  [self updateMask];
}

- (void)updateMask {
  NSSize window = self.superview.bounds.size;
  NSRect bounds = self.bounds;
  CGMutablePathRef path = CGPathCreateMutable();
  CGFloat r = MIN(self.radius, MIN(bounds.size.width, bounds.size.height) / 2);
  CGPathAddRoundedRect(path, nil, bounds, r, r);
  if (self.hasHole) {
    // the hole's insets are from the window, this view's coordinates start at its own inset
    NSRect hole = NSMakeRect(self.holeInsets.left - self.insets.left,
                             self.holeInsets.bottom - self.insets.bottom,
                             window.width - self.holeInsets.left - self.holeInsets.right,
                             window.height - self.holeInsets.top - self.holeInsets.bottom);
    if (hole.size.width > 0 && hole.size.height > 0) {
      CGFloat hr = MIN(self.holeRadius, MIN(hole.size.width, hole.size.height) / 2);
      CGPathAddRoundedRect(path, nil, hole, hr, hr);
    }
  }
  CAShapeLayer* mask = (CAShapeLayer*)self.layer.mask;
  if (![mask isKindOfClass:CAShapeLayer.class]) {
    mask = [CAShapeLayer layer];
    mask.fillRule = kCAFillRuleEvenOdd;
    self.layer.mask = mask;
  }
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  mask.frame = bounds;
  mask.path = path;
  [CATransaction commit];
  CGPathRelease(path);
}
@end

@interface TautGlassState : NSObject
@property(strong) NSMutableArray<TautPaneView*>* panes;
@property(strong) NSColor* windowBackground;
@end
@implementation TautGlassState
- (instancetype)init {
  if ((self = [super init])) _panes = [NSMutableArray new];
  return self;
}
@end

// macos 26 draws the window background with an effect view beside the content view, which glass behind the page would only refract
static void ShowWindowBackground(NSView* content, TautGlassState* state, bool show) {
  NSWindow* window = content.window;
  for (NSView* view in content.superview.subviews)
    if ([view isKindOfClass:NSVisualEffectView.class]) view.hidden = !show;
  if (show) {
    if (state.windowBackground) window.backgroundColor = state.windowBackground;
  } else {
    state.windowBackground = window.backgroundColor;
    window.backgroundColor = NSColor.clearColor;
  }
  window.opaque = show;
}

static napi_value Throw(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message);
  return nullptr;
}

static napi_value JsBool(napi_env env, bool value) {
  napi_value out;
  napi_get_boolean(env, value, &out);
  return out;
}

static napi_value Prop(napi_env env, napi_value object, const char* name) {
  napi_value out;
  if (napi_get_named_property(env, object, name, &out) != napi_ok) return nullptr;
  napi_valuetype type;
  napi_typeof(env, out, &type);
  return (type == napi_undefined || type == napi_null) ? nullptr : out;
}

static double NumberAt(napi_env env, napi_value array, uint32_t i) {
  napi_value item;
  double out = 0;
  if (napi_get_element(env, array, i, &item) == napi_ok)
    napi_get_value_double(env, item, &out);
  return out;
}

static double NumProp(napi_env env, napi_value object, const char* name, double fallback) {
  napi_value value = Prop(env, object, name);
  double out = fallback;
  if (value) napi_get_value_double(env, value, &out);
  return out;
}

static NSString* StringProp(napi_env env, napi_value object, const char* name) {
  napi_value value = Prop(env, object, name);
  char buffer[32] = "";
  if (!value || napi_get_value_string_utf8(env, value, buffer, sizeof(buffer), nullptr) != napi_ok)
    return nil;
  return @(buffer);
}

static NSEdgeInsets InsetsProp(napi_env env, napi_value object, CGFloat scale) {
  napi_value value = Prop(env, object, "insets");
  if (!value) return NSEdgeInsetsZero;
  return NSEdgeInsetsMake(NumberAt(env, value, 0) * scale, NumberAt(env, value, 3) * scale,
                          NumberAt(env, value, 2) * scale, NumberAt(env, value, 1) * scale);
}

static NSColor* ColorProp(napi_env env, napi_value object, const char* name) {
  napi_value value = Prop(env, object, name);
  if (!value) return nil;
  return [NSColor colorWithSRGBRed:NumberAt(env, value, 0) / 255.0
                             green:NumberAt(env, value, 1) / 255.0
                              blue:NumberAt(env, value, 2) / 255.0
                             alpha:NumberAt(env, value, 3)];
}

static NSView* ContentViewFromHandle(napi_env env, napi_value handle) {
  void* data = nullptr;
  size_t length = 0;
  if (napi_get_buffer_info(env, handle, &data, &length) != napi_ok ||
      length < sizeof(void*))
    return nil;
  return (__bridge NSView*)(*(void**)data);
}

static void Release(NSView* content) {
  TautGlassState* state = objc_getAssociatedObject(content, kGlassStateKey);
  if (!state) return;
  for (NSView* pane in state.panes) [pane removeFromSuperview];
  ShowWindowBackground(content, state, true);
  KeepActive(content.window, NO);
  objc_setAssociatedObject(content, kGlassStateKey, nil, OBJC_ASSOCIATION_RETAIN);
}

API_AVAILABLE(macos(26.0))
static TautPaneView* MakePane() {
  TautPaneView* pane = [TautPaneView new];
  pane.wantsLayer = YES;
  // fixed distances to every edge, so AppKit resizes it with the window
  pane.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  pane.under = [NSView new];
  pane.under.wantsLayer = YES;
  pane.glass = [NSGlassEffectView new];
  for (NSView* view in @[ pane.under, pane.glass ]) {
    view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [pane addSubview:view];
  }
  return pane;
}

API_AVAILABLE(macos(26.0))
static void ConfigurePane(napi_env env, TautPaneView* pane, napi_value spec, NSSize window, CGFloat scale) {
  NSEdgeInsets insets = InsetsProp(env, spec, scale);
  pane.insets = insets;
  pane.radius = NumProp(env, spec, "radius", 0) * scale;
  napi_value hole = Prop(env, spec, "hole");
  pane.hasHole = hole != nullptr;
  if (hole) {
    pane.holeInsets = InsetsProp(env, hole, scale);
    pane.holeRadius = NumProp(env, hole, "radius", 0) * scale;
  }
  pane.frame = NSMakeRect(insets.left, insets.bottom, window.width - insets.left - insets.right,
                          window.height - insets.top - insets.bottom);
  pane.under.frame = pane.bounds;
  pane.glass.frame = pane.bounds;
  NSColor* under = ColorProp(env, spec, "under");
  pane.under.layer.backgroundColor = under.CGColor;
  pane.under.hidden = under == nil;

  NSGlassEffectView* glass = (NSGlassEffectView*)pane.glass;
  glass.style = [StringProp(env, spec, "style") isEqualToString:@"clear"]
                    ? NSGlassEffectViewStyleClear
                    : NSGlassEffectViewStyleRegular;
  // private, so only applied when this macOS has it
  double variant = NumProp(env, spec, "variant", -1);
  if (variant >= 0 && [glass respondsToSelector:NSSelectorFromString(@"set_variant:")])
    [glass setValue:@((NSInteger)variant) forKey:@"_variant"];
  glass.tintColor = ColorProp(env, spec, "tint");
  NSString* appearance = StringProp(env, spec, "appearance");
  pane.appearance = [appearance isEqualToString:@"dark"]    ? [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua]
                    : [appearance isEqualToString:@"light"] ? [NSAppearance appearanceNamed:NSAppearanceNameAqua]
                                                            : nil;
  [pane setNeedsLayout:YES];
}

API_AVAILABLE(macos(26.0)) static napi_value SetGlassOn(napi_env env, napi_value* args) {
  NSView* content = ContentViewFromHandle(env, args[0]);
  if (!content.window) return Throw(env, "no window for handle");

  napi_valuetype layerType;
  napi_typeof(env, args[1], &layerType);
  if (layerType != napi_object) {
    Release(content);
    return JsBool(env, true);
  }
  napi_value layer = args[1];
  CGFloat scale = NumProp(env, layer, "scale", 1);
  napi_value keepValue = Prop(env, layer, "keepActive");
  bool keepActive = false;
  if (keepValue) napi_get_value_bool(env, keepValue, &keepActive);

  TautGlassState* state = objc_getAssociatedObject(content, kGlassStateKey);
  if (!state) {
    state = [TautGlassState new];
    objc_setAssociatedObject(content, kGlassStateKey, state, OBJC_ASSOCIATION_RETAIN);
    ShowWindowBackground(content, state, false);
  }

  napi_value panes = Prop(env, layer, "panes");
  uint32_t count = 0;
  if (panes) napi_get_array_length(env, panes, &count);
  while (state.panes.count > count) {
    [state.panes.lastObject removeFromSuperview];
    [state.panes removeLastObject];
  }
  while (state.panes.count < count) [state.panes addObject:MakePane()];

  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  // bottom to top, all under the page
  NSView* below = nil;
  for (uint32_t i = 0; i < count; i++) {
    napi_value spec;
    napi_get_element(env, panes, i, &spec);
    TautPaneView* pane = state.panes[i];
    ConfigurePane(env, pane, spec, content.bounds.size, scale);
    if (below)
      [content addSubview:pane positioned:NSWindowAbove relativeTo:below];
    else
      [content addSubview:pane positioned:NSWindowBelow relativeTo:nil];
    below = pane;
  }
  [CATransaction commit];
  KeepActive(content.window, keepActive);
  return JsBool(env, true);
}

// supported(): whether this macOS has Liquid Glass
static napi_value Supported(napi_env env, napi_callback_info info) {
  if (@available(macOS 26.0, *)) return JsBool(env, true);
  return JsBool(env, false);
}

// setGlass(handle, layer): handle is BrowserWindow.getNativeWindowHandle(), see the top of this file
static napi_value SetGlass(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) return Throw(env, "setGlass(handle, layer)");
  if (@available(macOS 26.0, *)) return SetGlassOn(env, args);
  return Throw(env, "Liquid Glass needs macOS 26");
}

NAPI_MODULE_INIT() {
  napi_property_descriptor props[] = {
      {"supported", nullptr, Supported, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setGlass", nullptr, SetGlass, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, 2, props);
  return exports;
}
