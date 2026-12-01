package com.flowcube.pda;

import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(PdaAppUpdatePlugin.class);
        registerPlugin(PdaScanBridgePlugin.class);
        // 设备凭据加密存储（2026-08-21 权衡修复）：Android Keystore AES-GCM
        registerPlugin(SecureStoragePlugin.class);
        super.onCreate(savedInstanceState);

        Window window = getWindow();

        // ── 1. 显示系统状态栏与底部导航栏（普通 App 模式）────────────────
        // 不隐藏系统 UI，让页面布局自动适配安全区域
        View decorView = window.getDecorView();
        decorView.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);

        // ── 2. 键盘弹出时自动上移内容，避免遮挡输入框 ────────────────────
        window.setSoftInputMode(
            WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
            | WindowManager.LayoutParams.SOFT_INPUT_STATE_HIDDEN
        );

        // ── 3. WebView 性能优化 ───────────────────────────────────────────
        if (getBridge() != null) {
            WebView webView = getBridge().getWebView();
            WebSettings settings = webView.getSettings();

            // 开启硬件加速渲染
            webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);

            // 文本大小不随系统字体缩放（工业设备字号固定）
            settings.setTextZoom(100);

            // 禁止用户手动缩放（扫码场景不需要捏合缩放）
            settings.setSupportZoom(false);
            settings.setBuiltInZoomControls(false);
            settings.setDisplayZoomControls(false);

            // 允许 JavaScript（Capacitor 默认已开启，显式确认）
            settings.setJavaScriptEnabled(true);

            // DOM Storage（localStorage / sessionStorage）
            settings.setDomStorageEnabled(true);

            // 缓存模式：优先使用缓存，断网也可打开已缓存页面
            settings.setCacheMode(WebSettings.LOAD_DEFAULT);

            // 允许硬件广播扫码直接触发 Web Audio 提示音（不要求先有触摸手势）
            settings.setMediaPlaybackRequiresUserGesture(false);

            // 禁止 HTTPS 页面加载明文 HTTP 混合内容，防止降级注入
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        }
    }
}
