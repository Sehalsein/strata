package com.sehalsein.strata.tv

import android.app.Application
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.request.crossfade
import com.sehalsein.strata.core.net.StrataClient

class StrataApplication : Application(), SingletonImageLoader.Factory {
    val services by lazy { AppServices(this) }

    override fun newImageLoader(context: PlatformContext): ImageLoader = ImageLoader.Builder(context)
        .components { add(OkHttpNetworkFetcherFactory(callFactory = { StrataClient.defaultHttp })) }
        .crossfade(200)
        .build()
}
