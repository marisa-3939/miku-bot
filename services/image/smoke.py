"""Exercise real CPU features on controlled text and encoding variants."""
import argparse
import io
import json
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
from server import Features


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--output')
    options = parser.parse_args()
    features = Features(json.loads(Path(options.config).read_text(encoding='utf-8')))
    font = ImageFont.truetype('C:/Windows/Fonts/msyh.ttc', 48)
    results = []
    output = Path(options.output) if options.output else None
    if output:
        output.mkdir(parents=True, exist_ok=True)
    for index, text in enumerate(['今天开心', '今天不开心', '日期2026!', '日期2027!']):
        image = Image.new('RGB', (512, 256), 'white')
        draw = ImageDraw.Draw(image)
        draw.ellipse((160, 15, 310, 155), fill='yellow', outline='black', width=4)
        draw.text((100, 175), text, fill='black', font=font)
        transparent = image.convert('RGBA')
        transparent.putdata([(*pixel[:3], 0 if pixel[:3] == (255, 255, 255) else 255) for pixel in transparent.getdata()])
        base = None
        for label, variant, format_name in [('png', image, 'PNG'), ('jpeg', image, 'JPEG'),
                                            ('half', image.resize((256, 128)), 'PNG'), ('alpha', transparent, 'PNG')]:
            data = io.BytesIO()
            variant.save(data, format=format_name, **({'quality': 70} if format_name == 'JPEG' else {}))
            if output:
                (output / f'{index}-{label}.{"jpg" if format_name == "JPEG" else "png"}').write_bytes(data.getvalue())
            result = features.extract(data.getvalue(), 'full')
            assert result['ocr']['detected'] > 0, 'Text detection failed'
            recognized = ''.join(block['text'] for block in result['ocr']['blocks'])
            assert recognized == text, (text, recognized)
            if base is None:
                base = result
            distance64 = (int(base['phash64'], 16) ^ int(result['phash64'], 16)).bit_count()
            distance256 = (int(base['phash256'], 16) ^ int(result['phash256'], 16)).bit_count()
            assert distance256 <= 12, (text, label, distance256)
            results.append({'expected': text, 'variant': label, 'distance64': distance64, 'distance256': distance256, **result})
    assert results[0]['ocr']['blocks'][0]['text'] != results[4]['ocr']['blocks'][0]['text']
    if output:
        (output / 'results.json').write_text(json.dumps(results, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'device': 'cpu', 'results': results}, ensure_ascii=False))


if __name__ == '__main__':
    main()
