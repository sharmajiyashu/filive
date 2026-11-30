import os
from PIL import Image, ImageDraw, ImageFilter

def create_1024_icon():
    fg_path = 'c:/Users/ADMIN/Desktop/projects/xamp/filive-app/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_foreground.webp'
    full_path = 'c:/Users/ADMIN/Desktop/projects/xamp/filive-app/android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.webp'
    
    out_dir_app = 'c:/Users/ADMIN/Desktop/projects/xamp/filive-app/assets/images'
    out_dir_pub = 'c:/Users/ADMIN/Desktop/projects/xamp/filive/public'
    
    # 1. Option A: Pure clean white background with logo perfectly centered (standard Google/Meta recommended)
    size = (1024, 1024)
    canvas_white = Image.new('RGBA', size, (255, 255, 255, 255))
    
    fg = Image.open(fg_path).convert('RGBA')
    bbox = fg.getbbox()
    if bbox:
        logo = fg.crop(bbox)
        # Resize logo to 720x720 with high-quality resampling
        logo_resized = logo.resize((720, 720), Image.Resampling.LANCZOS)
        # Center on 1024x1024
        pos = ((1024 - 720) // 2, (1024 - 720) // 2)
        canvas_white.paste(logo_resized, pos, logo_resized)
    
    # Save white background icon
    out_path_white = os.path.join(out_dir_app, 'app_icon_1024.png')
    canvas_white.convert('RGB').save(out_path_white, 'PNG', quality=95)
    
    out_pub_white = os.path.join(out_dir_pub, 'app_icon_1024.png')
    canvas_white.convert('RGB').save(out_pub_white, 'PNG', quality=95)
    
    # Also save one on Desktop for convenience if possible
    try:
        desktop_icon = 'c:/Users/ADMIN/Desktop/app_icon_1024.png'
        canvas_white.convert('RGB').save(desktop_icon, 'PNG', quality=95)
        print(f"Saved to Desktop: {desktop_icon}")
    except Exception as e:
        print(f"Could not save to desktop: {e}")

    print(f"✅ Generated 1024x1024 icon at:\n1. {out_path_white}\n2. {out_pub_white}")

if __name__ == '__main__':
    create_1024_icon()
