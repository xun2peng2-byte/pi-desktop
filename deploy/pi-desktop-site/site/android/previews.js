"use strict";

const preview = document.getElementById("preview");
const controls = document.querySelectorAll(".tabs button");
for (const tab of controls) {
  tab.addEventListener("click", () => {
    for (const button of controls) button.setAttribute("aria-pressed", String(button === tab));
    preview.src = tab.dataset.image;
    preview.alt = tab.dataset.alt;
  });
}
