package com.sehalsein.strata.tv

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import com.sehalsein.strata.tv.ui.StrataApp

class MainActivity : ComponentActivity() {
    private val services get() = (application as StrataApplication).services

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { StrataApp(services) }
    }

    override fun onStart() {
        super.onStart()
        if (services.watching.value != null) services.engine.unpark()
    }

    /** Off screen (Home, another app, standby): the decoder and the network are let go of, and the place is saved. */
    override fun onStop() {
        super.onStop()
        if (services.watching.value != null) services.engine.park()
    }

    override fun onDestroy() {
        super.onDestroy()
        if (isFinishing && services.watching.value != null) services.closePlayer()
    }
}
