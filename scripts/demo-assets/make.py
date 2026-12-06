# Generates the demo evidence images (Pillow). Run: python3 make.py
from PIL import Image, ImageDraw, ImageFont
import os
F = os.path.join(os.path.dirname(__file__), "../../ios/Sources/Fonts")
def font(n, s): return ImageFont.truetype(f"{F}/PlusJakartaSans-{n}.ttf", s)
W, H = 1200, 800

def settings(dark, path):
    bg, card, fg, mute, acc, line = ((0x16,0x16,0x14),(0x22,0x22,0x1F),(0xF2,0xEF,0xE6),(0x9A,0x96,0x8B),(0xFF,0xF0,0x9E),(0x34,0x34,0x30)) if dark else ((0xF9,0xF5,0xE8),(0xFF,0xFD,0xF7),(0x1F,0x1D,0x1A),(0x6B,0x66,0x5C),(0x15,0x65,0xC0),(0xE6,0xE0,0xD0))
    im = Image.new("RGB", (W, H), bg); d = ImageDraw.Draw(im)
    d.text((70, 60), "Appearance", font=font("Bold", 56), fill=fg)
    rows = [("Theme", "Dark" if dark else "Light"), ("Accent", "Butter" if dark else "Marine"), ("Haptics", "On"), ("Text size", "Default")]
    y = 190
    d.rounded_rectangle((70, y, W-70, y+4*110), 36, fill=card, outline=line, width=2)
    for i, (a, b) in enumerate(rows):
        yy = y + i*110
        if i: d.line((120, yy, W-120, yy), fill=line, width=2)
        d.text((120, yy+30), a, font=font("Medium", 40), fill=fg)
        d.text((W-120, yy+30), b, font=font("Medium", 40), fill=mute, anchor="ra")
    d.rounded_rectangle((70, 690, 330, 760), 35, fill=acc)
    d.text((200, 725), "Save", font=font("SemiBold", 34), fill=(0x16,0x16,0x14) if dark else (255,255,255), anchor="mm")
    im.save(path)

def chart(path):
    bg, fg, mute, a, b = (0xFF,0xFD,0xF7),(0x1F,0x1D,0x1A),(0x6B,0x66,0x5C),(0xBC,0x52,0x46),(0x15,0x65,0xC0)
    im = Image.new("RGB", (W, H), bg); d = ImageDraw.Draw(im)
    d.text((70, 50), "Login test failures, last 50 CI runs", font=font("Bold", 46), fill=fg)
    base = 690
    for i, (lab, v, c) in enumerate([("Before", 18, a), ("After", 0, b)]):
        x = 260 + i*400
        h = max(v*22, 8)
        d.rounded_rectangle((x, base-h, x+240, base), 16, fill=c)
        d.text((x+120, base-h-48), str(v), font=font("Bold", 44), fill=fg, anchor="ma")
        d.text((x+120, base+20), lab, font=font("Medium", 36), fill=mute, anchor="ma")
    d.line((120, base, W-120, base), fill=(0xE6,0xE0,0xD0), width=3)
    im.save(path)

def diagram(path):
    bg, fg, mute, acc = (0xFF,0xFD,0xF7),(0x1F,0x1D,0x1A),(0x6B,0x66,0x5C),(0x15,0x65,0xC0)
    im = Image.new("RGB", (W, H), bg); d = ImageDraw.Draw(im)
    d.text((70, 60), "Quick start", font=font("Bold", 56), fill=fg)
    for i, (t, s) in enumerate([("Install", "npm i commander"), ("Define", "program.option()"), ("Run", "program.parse()")]):
        x = 70 + i*370
        d.rounded_rectangle((x, 250, x+320, 500), 36, fill=acc)
        d.text((x+160, 340), t, font=font("Bold", 48), fill=(255,255,255), anchor="mm")
        d.text((x+160, 420), s, font=font("Medium", 28), fill=(220,232,248), anchor="mm")
        if i < 2: d.text((x+345, 375), ">", font=font("Bold", 60), fill=acc, anchor="mm")
    d.text((70, 620), "Three steps from zero to a working CLI.", font=font("Medium", 36), fill=mute)
    im.save(path)

def retry_ui(path):
    bg, card, fg, mute, acc, line = (0xF9,0xF5,0xE8),(0xFF,0xFD,0xF7),(0x1F,0x1D,0x1A),(0x6B,0x66,0x5C),(0x15,0x65,0xC0),(0xE6,0xE0,0xD0)
    im = Image.new("RGB", (W, H), bg); d = ImageDraw.Draw(im)
    d.text((70, 55), "Job queue", font=font("Bold", 54), fill=fg)
    d.rounded_rectangle((70, 170, W-70, 170+3*120), 36, fill=card, outline=line, width=2)
    rows = [("Concurrency", "2"), ("Retries", "3"), ("Reject on clear", "Off")]
    for i, (a, b) in enumerate(rows):
        yy = 170 + i*120
        if i: d.line((120, yy, W-120, yy), fill=line, width=2)
        d.text((120, yy+34), a, font=font("Medium", 40), fill=fg)
        if a == "Retries":
            # the new control: a stepper
            x = W-120
            d.rounded_rectangle((x-300, yy+22, x, yy+98), 38, fill=(0xEF,0xE9,0xD8))
            d.text((x-255, yy+36), "-", font=font("SemiBold", 44), fill=fg)
            d.text((x-150, yy+60), b, font=font("Bold", 44), fill=acc, anchor="mm")
            d.text((x-45, yy+36), "+", font=font("SemiBold", 44), fill=fg)
        else:
            d.text((W-120, yy+34), b, font=font("Medium", 40), fill=mute, anchor="ra")
    d.rounded_rectangle((70, 560, W-70, 640), 30, fill=(0xE6,0xF0,0xE6))
    d.text((110, 580), "A failing job now retries 3 times before it rejects.", font=font("Medium", 32), fill=(0x2E,0x7D,0x32))
    d.rounded_rectangle((70, 690, 330, 760), 35, fill=acc)
    d.text((200, 725), "Save", font=font("SemiBold", 34), fill=(255,255,255), anchor="mm")
    im.save(path)

retry_ui("retry-ui.png")
settings(False, "settings-light.png"); settings(True, "settings-dark.png"); chart("login-failures.png"); diagram("quick-start.png")
