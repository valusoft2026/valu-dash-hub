package com.valusoft.valudash

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.provider.Settings
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JsPromptResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Valu Dash for Android tablets, Fire tablets, Fire TV and Android TV: a window onto your hub, like the Windows app.
 * The pages are the hub's own web app. What this shell adds is in assets/shell.js (the link between page and app, the
 * remote's arrow keys, Back) and below (hub address, microphone, downloads, full-screen video, updates).
 */
class MainActivity : ComponentActivity() {
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private val prefs by lazy { getSharedPreferences("hub", Context.MODE_PRIVATE) }
    private val ui = Handler(Looper.getMainLooper())
    private val io = Executors.newCachedThreadPool()
    private val shellJs by lazy { assets.open("shell.js").bufferedReader().use { it.readText() } }
    private val isTv by lazy {
        packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK) || packageManager.hasSystemFeature("amazon.hardware.fire_tv")
    }
    private val assetLoader by lazy {
        WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
    }

    private var active = ""                      // the hub address in use now (home or Internet)
    private var popup: WebView? = null           // a sign-in page (Amazon, Google…) over the hub
    private var fullView: View? = null           // a video in full screen
    private var fullDone: WebChromeClient.CustomViewCallback? = null
    private var picker: ValueCallback<Array<Uri>>? = null
    private var micAsk: PermissionRequest? = null
    private var afterStorage: (() -> Unit)? = null
    private var pendingApk: File? = null
    private var problem: AlertDialog? = null

    private val askMic = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        micAsk?.let { if (ok) it.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else it.deny() }
        micAsk = null
    }
    private val askStorage = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        if (ok) afterStorage?.invoke() else toast("Valu Dash needs permission to save to Downloads")
        afterStorage = null
    }
    private val pickFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        picker?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data))
        picker = null
    }
    private val allowInstalls = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        pendingApk?.let { if (canInstall()) install(it) }
    }

    // ---------- start ----------
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).isAppearanceLightStatusBars = false
        root = FrameLayout(this).apply { setBackgroundColor(BG) }
        setContentView(root)
        // the page stays clear of the status bar, the navigation bar and the keyboard; a full-screen video doesn't have to
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, ins ->
            val i = ins.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            if (fullView != null) v.setPadding(0, 0, 0, 0) else v.setPadding(i.left, i.top, i.right, i.bottom)
            WindowInsetsCompat.CONSUMED
        }
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) { override fun handleOnBackPressed() = back() })
        makeWeb()
        loadHome()
        checkUpdate(false)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setUp(w: WebView) {
        w.setBackgroundColor(BG)
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            javaScriptCanOpenWindowsAutomatically = true
            setSupportMultipleWindows(true)
            allowFileAccess = false
            allowContentAccess = false
            useWideViewPort = true
            loadWithOverviewMode = true
            textZoom = 100
        }
        CookieManager.getInstance().setAcceptCookie(true)
    }

    private fun makeWeb() {
        web = WebView(this)
        setUp(web)
        web.webViewClient = HubClient()
        web.webChromeClient = HubChrome()
        web.setDownloadListener { url, agent, disposition, mime, _ -> download(url, agent, disposition, mime) }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "vdAndroid", setOf("*")) { _, msg, origin, mainFrame, reply ->
                if (mainFrame) heard(msg.data, originOf(origin)) { reply.postMessage(it) }
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) WebViewCompat.addDocumentStartJavaScript(web, shellJs, setOf("*"))
        root.addView(web, 0, FrameLayout.LayoutParams(MATCH, MATCH))
        web.requestFocus()
    }

    // ---------- which hub (home address, or the Internet address when you're away) ----------
    private var homeHub: String
        get() = prefs.getString("hub", "") ?: ""
        set(v) = prefs.edit().putString("hub", v).apply()
    private var extHub: String
        get() = prefs.getString("external", "") ?: ""
        set(v) = prefs.edit().putString("external", v).apply()

    private fun query() = "?app=android" + if (isTv) "&tv=1" else ""

    private fun loadHome() {
        val home = homeHub
        if (home.isEmpty()) { active = ""; web.loadUrl("$APP/assets/connect.html" + query()); return }
        val ext = extHub
        io.execute {
            val use = if (ext.isEmpty() || answers(home, 1500)) home else if (answers(ext, 5000)) ext else home
            ui.post { if (!isDestroyed && homeHub == home) { active = use; web.loadUrl(use + "/" + query()) } }
        }
    }

    private fun health(origin: String, ms: Int): JSONObject? {
        val c = URL("$origin/api/health").openConnection() as HttpURLConnection
        c.connectTimeout = ms; c.readTimeout = ms
        try {
            val t = c.inputStream.bufferedReader().use { it.readText().take(20000) }
            return runCatching { JSONObject(t) }.getOrNull()?.takeIf { it.optString("app") == "valu-dash" }
        } finally { c.disconnect() }
    }

    private fun answers(origin: String, ms: Int) = runCatching { health(origin, ms) }.getOrNull() != null

    private fun normalize(input: String): String {
        var u = input.trim()
        require(u.isNotEmpty()) { "Enter your hub address" }
        if (!u.matches(Regex("(?i)^https?://.*"))) u = "http://$u"
        val p = Uri.parse(u)
        val host = p.host?.lowercase()
        require(!host.isNullOrEmpty()) { "That doesn’t look like an address" }
        val scheme = p.scheme!!.lowercase()
        val usual = if (scheme == "https") 443 else 80
        val port = when {
            p.port > 0 -> p.port
            scheme == "http" && !host.matches(Regex(".*\\.(com|net|org|io|app|dev|home|me)$")) -> 47823
            else -> usual
        }
        val h = if (host.contains(':')) "[$host]" else host
        return "$scheme://$h" + if (port == usual) "" else ":$port"
    }

    private fun forgetHub() { prefs.edit().remove("hub").remove("external").apply(); loadHome() }

    // ---------- messages from the page (see shell.js) ----------
    private fun heard(data: String?, from: String, answer: (String) -> Unit) {
        // only the hub's own page and the app's connect screen may talk to the app, never another site's page framed inside them
        if (from != APP && (active.isEmpty() || from != active)) return
        val m = runCatching { JSONObject(data ?: "{}") }.getOrNull() ?: return
        fromPage(m.optString("cmd"), m.optString("arg"), from) { ok, v ->
            answer(JSONObject().put("id", m.optInt("id")).put(if (ok) "ok" else "error", v).toString())
        }
    }

    private fun fromPage(cmd: String, arg: String, from: String, reply: (Boolean, Any) -> Unit) {
        when (cmd) {
            "getHub" -> reply(true, JSONObject().put("mode", "hub").put("hub", active).put("home", homeHub).put("external", extHub)
                .put("recent", JSONArray(prefs.getString("recent", "[]"))).put("version", BuildConfig.VERSION_NAME))
            "testHub" -> io.execute {
                val r = runCatching {
                    val o = normalize(arg)
                    val j = try { health(o, 6000) } catch (e: Exception) {
                        throw Exception("Nothing answered at $o. Check the address and port, and that the hub is running.")
                    } ?: throw Exception("$o answered, but it isn’t a Valu Dash hub.")
                    JSONObject().put("origin", o).put("version", j.optString("version"))
                }
                ui.post { r.fold({ reply(true, it) }, { reply(false, it.message ?: "That didn’t work") }) }
            }
            "setHub" -> runCatching { normalize(arg) }.fold({ o ->
                val old = JSONArray(prefs.getString("recent", "[]"))
                val recent = (listOf(o) + (0 until old.length()).map { old.getString(it) }.filter { it != o }).take(5)
                prefs.edit().putString("hub", o).remove("external").putString("recent", JSONArray(recent).toString()).apply()
                reply(true, JSONObject().put("ok", true)); ui.postDelayed({ loadHome() }, 50)
            }, { reply(false, it.message ?: "That didn’t work") })
            "changeHub" -> { reply(true, true); ui.postDelayed({ forgetHub() }, 50) }
            "setExternal" -> {
                val v = arg.trim().trimEnd('/')
                val ok = v.isEmpty() || v.startsWith("https://", true)
                // ignored while using the Internet address itself, so a bad edit from away can't lock this screen out
                if (ok) extHub = if (v.isEmpty()) "" else runCatching { normalize(v) }.getOrDefault("")
                reply(true, JSONObject().put("ok", ok))
            }
            "demo" -> if (from == APP) { reply(true, true); ui.post { web.loadUrl("$APP/assets/www/index.html" + query() + "&demo=1") } }
            "awake" -> if (arg == "1") window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            "exit" -> finish()
        }
    }

    // ---------- Back and the remote's Menu button ----------
    private fun back() {
        val p = popup
        when {
            fullView != null -> leaveFull()
            p != null -> if (p.canGoBack()) p.goBack() else closePopup()
            // shell.js closes what is open, then goes to the page before; it answers false when there is nothing left to go back to
            else -> web.evaluateJavascript("window.__vdBack ? window.__vdBack() : false") { if (it != "true") finish() }
        }
    }

    override fun onKeyUp(code: Int, e: KeyEvent): Boolean {
        if (code == KeyEvent.KEYCODE_MENU) { menu(); return true }
        return super.onKeyUp(code, e)
    }

    private fun menu() {
        val items = arrayOf("Reload", "Change hub", "Check for updates", "Close Valu Dash")
        AlertDialog.Builder(this).setTitle("Valu Dash ${BuildConfig.VERSION_NAME}").setItems(items) { _, i ->
            when (i) { 0 -> loadHome(); 1 -> forgetHub(); 2 -> checkUpdate(true); 3 -> finish() }
        }.show()
    }

    // ---------- the page ----------
    private fun originOf(u: Uri?): String = u?.let { runCatching { if (it.scheme == "http" || it.scheme == "https") normalizeExact(it) else "" }.getOrDefault("") } ?: ""
    private fun normalizeExact(u: Uri): String {
        val usual = if (u.scheme == "https") 443 else 80
        return "${u.scheme}://${u.host?.lowercase()}" + if (u.port <= 0 || u.port == usual) "" else ":${u.port}"
    }

    private fun external(u: Uri): Boolean {
        val i = Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return runCatching { startActivity(i); true }.getOrDefault(false)
    }

    private inner class HubClient : WebViewClient() {
        override fun shouldInterceptRequest(v: WebView, r: WebResourceRequest): WebResourceResponse? = assetLoader.shouldInterceptRequest(r.url)

        override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
            if (!r.isForMainFrame) return false
            val o = originOf(r.url)
            if (o == APP) {   // "Exit demo" leaves ?demo=1 out: back to the connect screen
                if (r.url.path?.endsWith("/index.html") == true && r.url.getQueryParameter("demo") != "1") { ui.post { loadHome() }; return true }
                return false
            }
            if (o.isNotEmpty() && (o == active || o == homeHub || o == extHub)) return false
            if (!external(r.url)) toast("There’s no app on this device that opens that link")
            return true
        }

        private val old = !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        override fun onPageCommitVisible(v: WebView, url: String) { if (old) v.evaluateJavascript(shellJs, null) }   // shell.js runs once per page

        override fun onPageFinished(v: WebView, url: String) {
            if (old) v.evaluateJavascript(shellJs, null)
            CookieManager.getInstance().flush()
        }

        override fun onReceivedError(v: WebView, r: WebResourceRequest, e: WebResourceError) {
            if (r.isForMainFrame && originOf(r.url) == active && active.isNotEmpty()) unreachable(e.description?.toString() ?: "")
        }

        override fun onRenderProcessGone(v: WebView, d: RenderProcessGoneDetail): Boolean {   // a TV stick short of memory: start the page again
            root.removeView(web); web.destroy(); makeWeb(); loadHome()
            return true
        }
    }

    private fun unreachable(why: String) {
        if (problem?.isShowing == true || isFinishing) return
        web.loadUrl("about:blank")
        problem = AlertDialog.Builder(this).setTitle("Can’t reach your Valu Dash hub")
            .setMessage("$active didn’t answer ($why).\nAre you on your home network?")
            .setCancelable(false)
            .setPositiveButton("Try again") { _, _ -> loadHome() }
            .setNeutralButton("Change hub") { _, _ -> forgetHub() }
            .setNegativeButton("Close") { _, _ -> finish() }.show()
    }

    private inner class HubChrome : WebChromeClient() {
        override fun onPermissionRequest(r: PermissionRequest) {   // Talk to Dash, and talking through a camera
            val mine = active.isNotEmpty() && originOf(r.origin) == active
            if (!mine || PermissionRequest.RESOURCE_AUDIO_CAPTURE !in r.resources) return r.deny()
            if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
                return r.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
            micAsk?.deny(); micAsk = r
            askMic.launch(Manifest.permission.RECORD_AUDIO)
        }

        // the way around for an old WebView (see shell.js); every other prompt() is an ordinary one
        override fun onJsPrompt(v: WebView, url: String, message: String, value: String?, result: JsPromptResult): Boolean {
            if (message != "vdAndroid") return super.onJsPrompt(v, url, message, value, result)
            result.confirm("")
            heard(value, originOf(Uri.parse(url))) { v.evaluateJavascript("window.__vdReply&&__vdReply(${JSONObject.quote(it)})", null) }
            return true
        }

        override fun onPermissionRequestCanceled(r: PermissionRequest) { if (micAsk == r) micAsk = null }

        override fun onShowFileChooser(v: WebView, cb: ValueCallback<Array<Uri>>, p: FileChooserParams): Boolean {
            picker?.onReceiveValue(null); picker = cb
            return runCatching { pickFile.launch(p.createIntent()); true }.getOrElse {
                picker = null; cb.onReceiveValue(null); toast("This device has no file picker"); true
            }
        }

        override fun onShowCustomView(view: View, cb: CustomViewCallback) {
            if (fullView != null) { cb.onCustomViewHidden(); return }
            fullView = view; fullDone = cb
            view.setBackgroundColor(0xFF000000.toInt())
            root.addView(view, FrameLayout.LayoutParams(MATCH, MATCH))
            view.requestFocus()
            WindowInsetsControllerCompat(window, root).apply {
                systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                hide(WindowInsetsCompat.Type.systemBars())
            }
            if (!isTv) requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_USER
            ViewCompat.requestApplyInsets(root)
        }

        override fun onHideCustomView() = leaveFull()

        override fun onCreateWindow(v: WebView, dialog: Boolean, gesture: Boolean, result: Message): Boolean {
            closePopup()
            val w = WebView(this@MainActivity); setUp(w)
            w.settings.setSupportMultipleWindows(false)
            w.webChromeClient = object : WebChromeClient() { override fun onCloseWindow(x: WebView) = closePopup() }
            w.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(x: WebView, r: WebResourceRequest): Boolean {
                    if (!r.isForMainFrame || x.visibility == View.VISIBLE) return false   // a sign-in under way stays here
                    // Amazon's sign-in is served by the hub itself (on its own port) and has to stay in the app;
                    // anything else opens in the browser, or here when there is none (most TVs)
                    val hubHost = Uri.parse(active.ifEmpty { APP }).host
                    if (r.url.host == hubHost || isTv || !external(r.url)) { show(x); return false }
                    ui.post { closePopup() }
                    return true
                }
            }
            w.visibility = View.INVISIBLE
            popup = w
            root.addView(w, FrameLayout.LayoutParams(MATCH, MATCH))
            (result.obj as WebView.WebViewTransport).webView = w
            result.sendToTarget()
            return true
        }

        private fun show(w: WebView) { w.visibility = View.VISIBLE; w.requestFocus(); toast("Press Back to return to Valu Dash") }
    }

    private fun closePopup() {
        val p = popup ?: return
        popup = null
        root.removeView(p); p.destroy()
        web.requestFocus()
    }

    private fun leaveFull() {
        val v = fullView ?: return
        fullView = null
        root.removeView(v)
        fullDone?.onCustomViewHidden(); fullDone = null
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        WindowInsetsControllerCompat(window, root).show(WindowInsetsCompat.Type.systemBars())
        ViewCompat.requestApplyInsets(root)
        web.requestFocus()
    }

    // ---------- clips to Downloads ----------
    private fun download(url: String, agent: String?, disposition: String?, mime: String?) {
        if (!URLUtil.isNetworkUrl(url)) { toast("This can’t be saved from the app"); return }
        val go = {
            val name = URLUtil.guessFileName(url, disposition, mime)
            runCatching {
                val r = DownloadManager.Request(Uri.parse(url)).setTitle(name).setMimeType(mime)
                    .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
                // the hub's sign-in goes only to the hub
                if (originOf(Uri.parse(url)) == active) CookieManager.getInstance().getCookie(url)?.let { r.addRequestHeader("Cookie", it) }
                agent?.let { r.addRequestHeader("User-Agent", it) }
                (getSystemService(DOWNLOAD_SERVICE) as DownloadManager).enqueue(r)
            }.fold({ toast("Saving $name to Downloads") }, { toast("Couldn’t save it: ${it.message}") })
            Unit
        }
        if (Build.VERSION.SDK_INT <= 28 && ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            afterStorage = go; askStorage.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
        } else go()
    }

    // ---------- updates: the newest hub release on GitHub carries the newest APK ----------
    private fun checkUpdate(asked: Boolean) = io.execute {
        val r = runCatching {
            val c = URL("https://api.github.com/repos/$REPO/releases/latest").openConnection() as HttpURLConnection
            c.connectTimeout = 10000; c.readTimeout = 15000
            c.setRequestProperty("Accept", "application/vnd.github+json"); c.setRequestProperty("User-Agent", "valu-dash-android")
            val assets = JSONObject(c.inputStream.bufferedReader().use { it.readText() }).getJSONArray("assets")
            (0 until assets.length()).map { assets.getJSONObject(it) }.mapNotNull { a ->
                APK.matchEntire(a.getString("name"))?.let { Triple(it.groupValues[1], a.getString("browser_download_url"), a.getLong("size")) }
            }.maxWithOrNull { a, b -> cmp(a.first, b.first) }
        }
        ui.post {
            if (isFinishing || isDestroyed) return@post
            val n = r.getOrNull()
            if (n != null && cmp(n.first, BuildConfig.VERSION_NAME) > 0) {
                AlertDialog.Builder(this).setTitle("Update available")
                    .setMessage("Valu Dash ${n.first} is ready (you have ${BuildConfig.VERSION_NAME}).")
                    .setPositiveButton("Update") { _, _ -> fetchUpdate(n.first, n.second, n.third) }
                    .setNegativeButton("Later", null).show()
            } else if (asked) toast(if (r.isFailure) "Couldn’t check for updates" else "You have the newest version (${BuildConfig.VERSION_NAME})")
        }
    }

    private fun cmp(a: String, b: String): Int {
        val x = a.split('.').map { it.toInt() }; val y = b.split('.').map { it.toInt() }
        for (i in 0..2) if (x[i] != y[i]) return x[i].compareTo(y[i])
        return 0
    }

    private fun fetchUpdate(ver: String, url: String, size: Long) {
        toast("Downloading Valu Dash $ver…")
        io.execute {
            val r = runCatching {
                val dir = File(cacheDir, "updates").apply { deleteRecursively(); mkdirs() }
                val f = File(dir, "Valu-Dash-Android-$ver.apk")
                val c = URL(url).openConnection() as HttpURLConnection
                c.connectTimeout = 15000; c.readTimeout = 60000
                c.inputStream.use { i -> f.outputStream().use { o -> i.copyTo(o) } }
                check(f.length() == size) { "the download was cut short" }
                f
            }
            ui.post { r.fold({ install(it) }, { toast("Couldn’t download the update: ${it.message}") }) }
        }
    }

    private fun canInstall() = Build.VERSION.SDK_INT < 26 || packageManager.canRequestPackageInstalls()

    private fun install(f: File) {   // Android itself refuses an APK that isn't signed with the same key as this one
        if (isDestroyed) return
        if (!canInstall()) {
            pendingApk = f
            toast("Allow Valu Dash to install updates, then come back")
            runCatching { allowInstalls.launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName"))) }
                .onFailure { toast("Turn on “Install unknown apps” for Valu Dash in this device’s settings, then try again") }
            return
        }
        pendingApk = null
        val u = FileProvider.getUriForFile(this, "$packageName.files", f)
        runCatching {
            startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(u, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
        }.onFailure { toast("Couldn’t open the installer") }
    }

    // ---------- housekeeping ----------
    override fun onPause() { super.onPause(); web.onPause(); CookieManager.getInstance().flush() }
    override fun onResume() { super.onResume(); web.onResume() }
    override fun onDestroy() {
        super.onDestroy()
        popup?.destroy(); popup = null
        root.removeAllViews(); web.destroy(); io.shutdown()
    }

    private fun toast(s: String) = Toast.makeText(this, s, Toast.LENGTH_LONG).show()

    companion object {
        private const val BG = 0xFF0B0D12.toInt()
        private const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
        private const val APP = "https://appassets.androidplatform.net"
        private const val REPO = "valusoft2026/valu-dash-hub"
        private val APK = Regex("Valu-Dash-Android-(\\d+\\.\\d+\\.\\d+)\\.apk")
    }
}
