package com.telestore.android.ui

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.telestore.android.R
import com.telestore.android.TeleStoreApp

/**
 * Modern Telegram Login & Credentials screen.
 * Saves api_id, api_hash, and phone number encrypted inside Android Keystore.
 */
class LoginActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_login)

        val app = application as TeleStoreApp
        val inputApiId = findViewById<EditText>(R.id.inputApiId)
        val inputApiHash = findViewById<EditText>(R.id.inputApiHash)
        val inputPhone = findViewById<EditText>(R.id.inputPhone)
        val txtError = findViewById<TextView>(R.id.txtLoginError)
        val btnSave = findViewById<Button>(R.id.btnSaveAndContinue)

        if (app.prefs.apiId.isNotEmpty()) inputApiId.setText(app.prefs.apiId)
        if (app.prefs.phoneNumber.isNotEmpty()) inputPhone.setText(app.prefs.phoneNumber)

        btnSave.setOnClickListener {
            val apiId = inputApiId.text.toString().trim()
            val apiHash = inputApiHash.text.toString().trim().lowercase()
            val phone = inputPhone.text.toString().trim()

            when {
                !apiId.matches(Regex("^\\d{4,12}$")) -> {
                    txtError.text = "api_id must be 4 to 12 digits (from my.telegram.org)."
                    txtError.visibility = View.VISIBLE
                }
                !apiHash.matches(Regex("^[0-9a-f]{32}$")) -> {
                    txtError.text = "api_hash must be 32 hexadecimal characters (0-9, a-f)."
                    txtError.visibility = View.VISIBLE
                }
                phone.length < 8 -> {
                    txtError.text = "Enter your Telegram phone number with country code (e.g. +91 9876543210)."
                    txtError.visibility = View.VISIBLE
                }
                else -> {
                    txtError.visibility = View.GONE
                    app.prefs.apiId = apiId
                    app.prefs.apiHash = apiHash
                    app.prefs.phoneNumber = phone
                    Toast.makeText(this, "Saved securely in Android Keystore!", Toast.LENGTH_SHORT).show()
                    startActivity(Intent(this, MainActivity::class.java))
                    finish()
                }
            }
        }
    }
}
