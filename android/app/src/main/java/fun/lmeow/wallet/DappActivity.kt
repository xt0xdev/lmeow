package `fun`.lmeow.wallet

import android.annotation.SuppressLint
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.webkit.WebViewAssetLoader

class DappActivity : AppCompatActivity() {
  private lateinit var engine: WebView
  private lateinit var dapp: WebView

  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    val url = EditText(this).apply {
      setText("http://127.0.0.1:8080/")
      hint = "dApp URL"
    }
    val go = Button(this).apply { text = "Open" }
    engine = WebView(this)
    dapp = WebView(this)
    root.addView(url)
    root.addView(go)
    root.addView(dapp, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
    setContentView(root)

    val loader = WebViewAssetLoader.Builder()
      .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
      .build()

    engine.settings.javaScriptEnabled = true
    engine.settings.domStorageEnabled = true
    engine.webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
        return loader.shouldInterceptRequest(request.url)
      }
    }
    engine.addJavascriptInterface(WalletBridge(this, engine), "LmeowAndroid")
    engine.loadUrl("https://appassets.androidplatform.net/assets/www/host.html")

    dapp.settings.javaScriptEnabled = true
    dapp.settings.domStorageEnabled = true
    dapp.addJavascriptInterface(DappBridge(engine, dapp), "LmeowAndroid")
    dapp.webViewClient = object : WebViewClient() {
      override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
        view.evaluateJavascript(PROVIDER, null)
      }
    }
    go.setOnClickListener { dapp.loadUrl(url.text.toString()) }
    dapp.loadUrl(url.text.toString())
  }

  companion object {
    const val PROVIDER = """
      (function(){
        if (window.lmeow && window.lmeow.isLmeow) return;
        var pending = {};
        window.__lmeowResolve = function(id, payload) {
          var wait = pending[id];
          if (!wait) return;
          delete pending[id];
          var data = JSON.parse(payload);
          if (data.error) wait.reject(new Error(data.error));
          else wait.resolve(data.result);
        };
        window.lmeow = {
          isLmeow: true,
          request: function(req) {
            var id = String(Date.now()) + Math.random();
            return new Promise(function(resolve, reject) {
              pending[id] = { resolve: resolve, reject: reject };
              LmeowAndroid.request(id, JSON.stringify({ type: 'dapp', method: req.method, params: req.params || {}, origin: location.origin }));
            });
          }
        };
        window.dispatchEvent(new Event('lmeow#initialized'));
      })();
    """
  }
}
