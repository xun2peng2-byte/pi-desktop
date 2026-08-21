package com.pi.desktop.review

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class BrandMarkLayoutTest {
    @Test
    fun centeredBaselineStaysInsideTheMarkForEitherAscentSign() {
        val positiveBaseline = centeredTextBaseline(height = 28, ascent = 15, descent = 4)
        val signedBaseline = centeredTextBaseline(height = 28, ascent = -15, descent = 4)

        assertEquals(19, positiveBaseline)
        assertEquals(19, signedBaseline)
        assertTrue(signedBaseline - 15 > 0)
        assertTrue(signedBaseline + 4 < 28)
    }
}
