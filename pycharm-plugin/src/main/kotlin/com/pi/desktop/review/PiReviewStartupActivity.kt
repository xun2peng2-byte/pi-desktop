package com.pi.desktop.review

import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.StartupActivity

class PiReviewStartupActivity : StartupActivity.DumbAware {
    override fun runActivity(project: Project) {
        project.getService(PiReviewProjectService::class.java)
    }
}
