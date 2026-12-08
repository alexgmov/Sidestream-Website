"""Build the illustrated Premiere menu guide, followed by the existing product demo.

Requires local Pillow and ffmpeg. No screenshots or remote media are fetched.
Output belongs only to the separate Cosmos preview.
"""
from pathlib import Path
import subprocess
import tempfile
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / 'public/landing/assets'
WIDTH, HEIGHT, FPS = 960, 600, 30
DURATION = 7.5
REGULAR = '/System/Library/Fonts/Supplemental/Arial.ttf'
BOLD = '/System/Library/Fonts/Supplemental/Arial Bold.ttf'
FONTS = {(size, bold): ImageFont.truetype(BOLD if bold else REGULAR, size) for size in (15, 18, 20, 22, 26, 28, 30, 34, 48) for bold in (False, True)}


def render(t):
    im = Image.new('RGB', (WIDTH, HEIGHT), '#f7f7f4')
    draw = ImageDraw.Draw(im)

    def text(x, y, value, size=22, color='#e6e6e6', bold=False):
        draw.text((x, y), value, font=FONTS[size, bold], fill=color)

    def box(bounds, color, radius=9, outline=None):
        draw.rounded_rectangle(bounds, radius, fill=color, outline=outline)

    phase = 0 if t < 2.5 else 1 if t < 4.5 else 2
    title = ['In Premiere Pro, click Window.', 'Choose Extensions.', 'Click Sidestream.'][phase]
    text(40, 24, title, 30, '#252b27', True)
    text(40, 64, 'After installing, fully quit and reopen Premiere first.' if phase == 0 else 'Some versions call this Extensions (Legacy).' if phase == 1 else 'The panel opens inside your workspace.', 18, '#6a7367')
    text(857, 32, f'0{phase + 1} / 03', 18, '#6a7367')

    # A deliberately simplified menu illustration, not a captured Premiere session.
    box((38, 110, 922, 550), '#222222', 15, '#373737')
    box((55, 123, 85, 153), '#07045e', 7)
    text(61, 127, 'Pr', 18, '#a9a4ff', True)
    text(98, 128, 'Premiere Pro', 20, '#dddddd', True)
    text(65, 174, 'File', 20, '#cccccc')
    text(125, 174, 'Edit', 20, '#cccccc')
    text(188, 174, 'Clip', 20, '#cccccc')
    text(250, 174, 'Sequence', 20, '#cccccc')
    if t >= 1.25 and t < 6.6:
        box((382, 164, 492, 204), '#4b4b4b', 5)
    text(394, 172, 'Window', 22, '#f7f7f7', True)
    text(519, 174, 'Help', 20, '#cccccc')
    draw.line((39, 211, 921, 211), fill='#111111', width=2)

    box((57, 228, 326, 430), '#191919', 5, '#3b3b3b')
    text(72, 242, 'Project', 18, '#bdbdbd')
    draw.line((71, 272, 311, 272), fill='#383838')
    box((72, 291, 149, 343), '#303030', 5)
    for n, length in enumerate([135, 101, 113]):
        box((164, 292 + n * 18, 164 + length, 299 + n * 18), '#3b3b3b', 3)
    box((341, 228, 904, 430), '#101010', 5, '#3b3b3b')
    text(359, 242, 'Program', 18, '#bdbdbd')
    draw.polygon([(603, 302), (603, 355), (643, 328)], fill='#343434')
    box((57, 443, 904, 534), '#191919', 5, '#3b3b3b')
    for y in (463, 493):
        draw.line((75, y, 884, y), fill='#343434')
    box((133, 466, 477, 489), '#7771a0', 3)
    box((133, 496, 477, 517), '#537c55', 3)
    draw.line((318, 447, 318, 528), fill='#7caeea', width=2)

    if 1.25 <= t < 6.6:
        box((382, 205, 663, 403), '#373737', 7, '#525252')
        text(402, 224, 'Workspaces', 26)
        text(629, 224, '›', 26)
        if t >= 3.15:
            box((388, 269, 657, 316), '#3478e6', 5)
        text(402, 278, 'Extensions', 26, '#ffffff', True)
        text(629, 278, '›', 26, '#ffffff')
        draw.line((395, 329, 650, 329), fill='#565656')
        text(402, 349, 'Tools', 26)
    if 3.6 <= t < 6.6:
        box((660, 267, 910, 330), '#373737', 7, '#525252')
        if t >= 5.2:
            box((666, 273, 904, 324), '#3478e6', 5)
        text(681, 282, 'Sidestream', 28, '#ffffff', True)
    if t >= 6.6:
        box((57, 228, 326, 430), '#1d1d1d', 5, '#6c93ca')
        text(73, 243, 'Sidestream', 22, '#f4f4f4', True)
        box((73, 285, 310, 325), '#303030', 20, '#4f4f4f')
        text(91, 293, 'Search YouTube', 18, '#adadad')
        text(91, 356, 'Ready for your next edit.', 15, '#b5b5b5')

    stops = [(0, (720, 454)), (1.1, (452, 192)), (2.5, (452, 192)), (3.1, (501, 303)), (4.5, (501, 303)), (5.2, (791, 307)), (6.6, (791, 307)), (7.5, (791, 307))]
    for (ta, start), (tb, end) in zip(stops, stops[1:]):
        if ta <= t <= tb:
            u = min(1, max(0, (t-ta)/(tb-ta)))
            u = u*u*(3-2*u)
            x, y = [a+(b-a)*u for a,b in zip(start,end)]
            break
    for click in (1.25, 5.9):
        elapsed = t-click
        if 0 <= elapsed <= .45:
            radius = 10 + 34 * elapsed / .45
            draw.ellipse((x-radius,y-radius,x+radius,y+radius), outline='#8eb8fa', width=3)
    if t < 6.6:
        points=[(x,y),(x+1,y+34),(x+10,y+26),(x+17,y+40),(x+24,y+36),(x+17,y+23),(x+29,y+23)]
        draw.polygon(points,fill='#ffffff',outline='#111111',width=2)
    text(40, 567, 'WINDOW  ›  EXTENSIONS  ›  SIDESTREAM', 18, '#606a5b', True)
    return im


with tempfile.TemporaryDirectory(prefix='sidestream-setup-') as directory:
    temp=Path(directory)
    intro=temp/'intro.mp4'
    process=subprocess.Popen(['ffmpeg','-y','-v','error','-f','rawvideo','-pix_fmt','rgb24','-s',f'{WIDTH}x{HEIGHT}','-r',str(FPS),'-i','-','-an','-c:v','libx264','-crf','20','-pix_fmt','yuv420p',str(intro)],stdin=subprocess.PIPE)
    for frame in range(round(DURATION*FPS)):
        process.stdin.write(render(frame/FPS).tobytes())
    process.stdin.close()
    if process.wait(): raise SystemExit('Intro render failed')
    render(4.8).save(ASSETS/'cosmos-setup-guide-poster.jpg',quality=90)
    # The last chapter uses the existing, real Sidestream product demonstration.
    outro=temp/'outro.mp4'
    filter_value=f"fps={FPS},scale=944:552:force_original_aspect_ratio=decrease,pad=960:600:(ow-iw)/2:48:color=0xf7f7f4,drawtext=fontfile='{BOLD}':text='Search, preview, download. Drag into your edit.':fontsize=25:fontcolor=0x252b27:x=24:y=12,setsar=1"
    subprocess.run(['ffmpeg','-y','-v','error','-i',str(ASSETS/'panel-demo-reference.mp4'),'-vf',filter_value,'-an','-c:v','libx264','-crf','21','-pix_fmt','yuv420p',str(outro)],check=True)
    manifest=temp/'concat.txt'
    manifest.write_text(f"file '{intro}'\nfile '{outro}'\n")
    output=ASSETS/'cosmos-setup-guide.mp4'
    subprocess.run(['ffmpeg','-y','-v','error','-f','concat','-safe','0','-i',str(manifest),'-c','copy','-movflags','+faststart',str(output)],check=True)
    print(f'{output}: {output.stat().st_size:,} bytes')
