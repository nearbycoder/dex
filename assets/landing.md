# Dex homepage media

The [homepage](../apps/web/src/client/components/landing.tsx) uses the locally hosted Geist 1.10.0 variable font. Its [license](../apps/web/public/landing/Geist-LICENSE.txt) ships alongside the WOFF2 files.

## Product tour

The [recording](../apps/web/public/landing/dex-tour.mp4) uses the Dex web client with a sample workspace and simulated responses. The mobile chapter uses the repository’s iOS and Android screenshots. The music is an original instrumental. The [English captions](../apps/web/public/landing/tour.vtt) describe the actions for each scene.

Keep the [README video](../docs/media/dex-promo.mp4) identical to the web video. The Worker serves byte ranges from the web copy. The current cut has a five-second opening, seventeen ten-second demonstrations and a five-second closing. When changing the edit, match the chapter menu, captions, MP4 chapter markers and duration label to the new timing.

## Interactive previews

The [demo switcher](../apps/web/src/client/components/landing-demo.tsx) plays a [silent reel](../apps/web/public/landing/dex-preview.mp4) of four six-second excerpts. It uses the same byte-range handler as the full video, with `?cut=preview`. Each button jumps to a clip boundary. Selecting the video opens the corresponding chapter in the full recording.

After replacing the tour, run `sh apps/web/scripts/landing-media.sh` from the repository root with FFmpeg and cwebp installed. The [script](../apps/web/scripts/landing-media.sh) crops the recording to the app window, adds a keyframe at each clip boundary and extracts the [chapter thumbnails](../apps/web/public/landing/chapters). Update the clip times and crop if the source edit changes.

## Day and night artwork

The homepage pairs a [pixel terminal](../apps/web/public/landing/dex.svg) with an alpine scene. The browser selects the [day](../apps/web/public/landing/valley-day.webp) or [night](../apps/web/public/landing/valley-night.webp) background before rendering. Narrow screens have dedicated [day](../apps/web/public/landing/valley-day-mobile.webp) and [night](../apps/web/public/landing/valley-night-mobile.webp) compositions. These four backgrounds were generated with the built-in image generation tool and encoded with cwebp at quality 92 for wide scenes and 90 for portraits. The [social card](../apps/web/public/landing/og.png) uses [og.html](og.html) rendered at 1200 × 630 with reduced motion.

<details>
<summary>Daylight landscape</summary>

A beautiful immersive widescreen 16:9 pixel-art sky and landscape wallpaper. Full bleed background art for a software product homepage, WITHOUT any lettering or interface elements. A bright fresh spring afternoon high in a peaceful alpine valley. Distinct, masterful, very deliberate 16-bit pixel art with clean visible square pixels and stepped outlines like a deluxe hand-crafted indie adventure game, no blur. The TOP 65 percent of the canvas is a vast luminous pale powder-blue sky very subtly graduating into warm ivory down by the horizon. Compositional requirement: the MIDDLE 50% of the image horizontally in that sky must be very empty, light, and perfectly open for later dark typography. Big dramatic painterly cumulus clouds of brilliant white with ice-blue and subtle periwinkle chunky pixel shadows billow into the picture from the far left and right edges of the frame at mid-height, leaving the middle still empty. A few high wisps of cloud at the outer corners of the blue sky. In the lower third: stacked layers of distant majestic, jagged snowcapped blue alpine mountains, hazy turquoise foothills, a sparkling turquoise lake in the valley and forested ridges of deep jade evergreens receding in layers. Foreground framing the bottom left and bottom right only: rolling sunlit fresh green grassy knolls with tiny white daisies and yellow and pink wildflower pixels, groups of tall beautiful individual dark evergreen pine trees along the far left and right sides rising up to about 50% image height. Gentle sunlight, calm and uplifting, vivid colors in the grass, airy light pastel sky. Let the horizon dip very low in the center. The viewer is on a meadow hill overlooking the valley. No central focal object. Delicate selective clusters of pixels, detailed enough for large displays. Absolutely NO words, NO people, NO buildings, NO characters, NO UI, NO icons, NO frames or borders, NO sun disc, NO stars. A landscape picture, never a website layout.

</details>

<details>
<summary>Night edit of the daylight landscape</summary>

Transform this entire pixel-art alpine valley to a magical, luminous moonlit NIGHT scene for dark mode. Keep the exact 16:9 composition, locations of the objects, horizon, details, pixel art style and silhouettes perfectly registered. Replace the daylight sky with a beautiful rich dark midnight indigo navy sky grading to a band of soft periwinkle violet and a tiny sliver of peach low at the horizon, and glowing cyan highlights on the edges of the ice blue and purple clouds and mountains. Deep blue-green forests, dark meadows sprinkled with a few warm golden fireflies. Add a scattering of very fine tiny white and light blue pixel stars, and a handful of bright little four-point pixel stars. Keep the upper center 55% of the sky very dark and almost clear for white lettering later. A delicate softly luminous slim crescent moon on the upper RIGHT at x=82% y=23% in the sky, small and iconic and distinct, pixel art. Moonlight sparkling on the lake. Dreamy, serene, crisp, saturated, perfectly crafted pixel art. Keep the center of the picture very uncluttered. No letters, text, logos or UI.

</details>

<details>
<summary>Portrait edit of the daylight landscape</summary>

Recompose this landscape as a tall 2:3 PORTRAIT wallpaper for phones. Retain the illustrated 16-bit pixel style, colors, and scenic alpine valley. It is essential that 72 percent of the image from the top is mostly clean empty light blue sky. Keep the sky the same bright airy powder blue, with broad softly graduated tones. There will be navy typography over it later so keep the central sky clear. Make the towering cumulus clouds much smaller, just a little white and periwinkle pixel art cloud framing on the extreme left and right edges at y=30-55%, only 9% wide on either side. Keep central 82% width uncluttered. Silhouettes of distant beautiful snowy blue mountain peaks START at y=71%, rolling green forests and the bright blue lake are clearly visible in a wide sweeping panorama at y=78-88%. Tall individual conifers and pine tree silhouettes along far left and right edges from y=63% down to the two grassy wildflower-covered corners. Rich nostalgic vibrant pixel art with visible square pixels and stepped edges in the clouds, mountains and evergreens. NO text, NO interface elements, NO logos, NO people. Full bleed portrait artwork.

</details>

<details>
<summary>Portrait night edit using the portrait day scene and the wide night scene</summary>

Edit IMAGE 1, the upright vertical 2:3 PORTRAIT wallpaper. Keep that portrait composition and portrait aspect, large areas of empty sky, low horizon and silhouettes identical. Transform the entire picture to night using IMAGE 2 ONLY as the color, atmosphere and lighting reference. The top 72 percent should be clean deep dark midnight indigo sky for overlaid white text later, with a few little fine white and light blue pixel stars scattered at the outside edges only. A small slender luminous crescent moon at x=82% and y=22% in the sky. Keep the center very open and dark. Distant horizon has a tiny bit of pink glowing light below a violet band. Ice blue edging on the clouds and on the majestic snow topped mountains, bright moonlight on the tiny turquoise lake, deep navy pines and sparkling fireflies in the foreground. Dreamy, peaceful luminous night pixel art. No text, no words, no UI, no people.

</details>

## Product tour artwork

The [computer illustration](../apps/web/public/landing/computer.webp) was generated with the built-in image generation tool and encoded as WebP with transparency.

<details>
<summary>Illustration prompt</summary>

A single iconic, beautifully crafted 16-bit pixel art illustration for the hero of the Dex open-source software website, isolated on TRANSPARENT background. Wide landscape canvas aspect 3:2. A very charming chunky vintage all-in-one compact personal computer in warm light ivory beige, 1980s boxy rounded CRT Macintosh-inspired shape, thick recessed bezel, one floppy disk slot, a tiny green LED and right-side ventilation slits. Three-quarter isometric view, facing the viewer and a little toward the LEFT, see its right side and top. The screen is large, very dark almost black deep forest glass. On the screen a large luminous bright mint green PIXEL SMILEY FACE consisting of two big tall vertical rectangular eyes and one big stepped U-shaped upward smile, simple, friendly, iconic and immediately legible. Subtle green CRT scan lines and little diagonal glass reflections. Directly in front extending diagonally toward the left foreground a chunky matching cream mechanical keyboard with individually shaded light keys and one mint enter key. Round beige wired mouse to the right in the foreground with a neat curved black cable. Beside the computer, on the far RIGHT a much smaller terracotta pot with a tiny bright green pixel cactus, pink blossom. A very few floating large four-point mint pixel sparkles and tiny green square glints in the negative space to either side of the monitor. Pixelated soft warm grey contact shadows underneath objects. Compact harmonious composition, calm and cheerful. Strong dark near-black pixel outlines, consistent crisp chunky square pixel grid, intentional stepped edges, selective pixel dithering in beige shadows, restricted tasteful warm beige, ivory, muted stone and mint green palette. High quality bespoke retro pixel illustration like a supremely polished cozy indie game sprite, not 3D, not a photo, no smooth vector curves. Fill nearly the whole canvas with the group while keeping all edges in frame. No logos, no letters, no text, no numbers, no watermark. No humans. No ground plane, no desk, no room, no backdrop. Real alpha transparency.

</details>
