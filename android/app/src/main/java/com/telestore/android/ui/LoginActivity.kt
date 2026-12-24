package com.telestore.android.ui

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.telestore.android.R
import com.telestore.android.TeleStoreApp
import com.telestore.android.sync.AuthState
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

/**
 * Live 3-step Telegram MTProto / TDLib Login screen:
 *   Step 1: api_id, api_hash, phone number -> sends real OTP code via TDLib
 *   Step 2: OTP verification code
 *   Step 3: 2FA cloud password (if enabled)
 */
class LoginActivity : AppCompatActivity() {

    private lateinit var app: TeleStoreApp
    private var pendingPhoneToSend: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_login)
        app = application as TeleStoreApp

        val stepCreds = findViewById<LinearLayout>(R.id.stepCredentials)
        val stepOtp = findViewById<LinearLayout>(R.id.stepOtp)
        val step2fa = findViewById<LinearLayout>(R.id.step2fa)

        val inputApiId = findViewById<EditText>(R.id.inputApiId)
        val inputApiHash = findViewById<EditText>(R.id.inputApiHash)
        val inputPhone = findViewById<EditText>(R.id.inputPhone)
        val inputOtp = findViewById<EditText>(R.id.inputOtpCode)
        val input2fa = findViewById<EditText>(R.id.input2faPassword)
        val txtHint = findViewById<TextView>(R.id.txtPasswordHint)
        val txtStatus = findViewById<TextView>(R.id.txtLoginStatus)
        val txtError = findViewById<TextView>(R.id.txtLoginError)

        if (app.prefs.apiId.isNotEmpty()) inputApiId.setText(app.prefs.apiId)
        if (app.prefs.phoneNumber.isNotEmpty()) inputPhone.setText(app.prefs.phoneNumber)

        fun showErr(msg: String) {
            runOnUiThread {
                txtStatus.visibility = View.GONE
                txtError.text = msg
                txtError.visibility = View.VISIBLE
            }
        }

        fun showStatus(msg: String) {
            runOnUiThread {
                txtError.visibility = View.GONE
                txtStatus.text = msg
                txtStatus.visibility = View.VISIBLE
            }
        }

        // Observe live TDLib authorization state transitions
        lifecycleScope.launch {
            app.tdLib.authState.collectLatest { st ->
                when (st) {
                    is AuthState.Initializing -> {
                        showStatus("Connecting to Telegram...")
                    }
                    is AuthState.WaitPhoneNumber -> {
                        stepCreds.visibility = View.VISIBLE
                        stepOtp.visibility = View.GONE
                        step2fa.visibility = View.GONE
                        val ph = pendingPhoneToSend
                        if (!ph.isNullOrBlank()) {
                            pendingPhoneToSend = null
                            showStatus("Sending OTP code to $ph...")
                            app.tdLib.sendPhoneNumber(ph) { err -> showErr(err) }
                        }
                    }
                    is AuthState.WaitCode -> {
                        txtStatus.visibility = View.GONE
                        stepCreds.visibility = View.GONE
                        stepOtp.visibility = View.VISIBLE
                        step2fa.visibility = View.GONE
                        showStatus("OTP sent! Check your Telegram app or SMS.")
                    }
                    is AuthState.WaitPassword -> {
                        txtStatus.visibility = View.GONE
                        stepCreds.visibility = View.GONE
                        stepOtp.visibility = View.GONE
                        step2fa.visibility = View.VISIBLE
                        txtHint.text = if (st.hint.isNotBlank()) "Hint: ${st.hint}" else "Enter your Telegram cloud password."
                    }
                    is AuthState.Ready -> {
                        Toast.makeText(this@LoginActivity, "Connected to Telegram!", Toast.LENGTH_SHORT).show()
                        startActivity(Intent(this@LoginActivity, MainActivity::class.java))
                        finish()
                    }
                    is AuthState.Error -> showErr(st.message)
                    else -> {}
                }
            }
        }

        findViewById<Button>(R.id.btnSendCode).setOnClickListener {
            val apiId = inputApiId.text.toString().trim()
            val apiHash = inputApiHash.text.toString().trim().lowercase()
            val rawPhone = inputPhone.text.toString().trim()
            val normalizedPhone = if (rawPhone.startsWith("+")) rawPhone else "+$rawPhone"

            when {
                !apiId.matches(Regex("^\\d{4,12}$")) -> showErr("api_id must be 4 to 12 digits.")
                !apiHash.matches(Regex("^[0-9a-f]{32}$")) -> showErr("api_hash must be 32 hex characters.")
                normalizedPhone.replace(Regex("[^0-9]"), "").length < 8 -> showErr("Enter phone with country code (e.g. +91 9876543210).")
                else -> {
                    app.prefs.apiId = apiId
                    app.prefs.apiHash = apiHash
                    app.prefs.phoneNumber = normalizedPhone
                    pendingPhoneToSend = normalizedPhone
                    showStatus("Connecting to Telegram...")
                    if (app.tdLib.authState.value is AuthState.WaitPhoneNumber) {
                        pendingPhoneToSend = null
                        app.tdLib.sendPhoneNumber(normalizedPhone) { err -> showErr(err) }
                    } else {
                        app.tdLib.startIfNeeded()
                    }
                }
            }
        }

        findViewById<Button>(R.id.btnVerifyCode).setOnClickListener {
            val code = inputOtp.text.toString().trim()
            if (code.length < 4) return@setOnClickListener showErr("Enter the verification code.")
            showStatus("Verifying code...")
            app.tdLib.submitCode(code) { err -> showErr(err) }
        }

        findViewById<Button>(R.id.btnVerifyPassword).setOnClickListener {
            val pw = input2fa.text.toString()
            if (pw.isEmpty()) return@setOnClickListener showErr("Enter your 2FA password.")
            showStatus("Checking password...")
            app.tdLib.submitPassword(pw) { err -> showErr(err) }
        }
    }
}
