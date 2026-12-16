"""The framed source raster shared by canvas images and Graph's photo sampler."""
from functools import lru_cache
from io import BytesIO
import json
import math
import random

import numpy as np
from PIL import Image

from . import effects, paper_background, photo_source
from .geometry import quad_mean_extent
from .fluted_glass import axis_pitches


def image_quad(project, key):
    if key in project.areas:
        return project.areas.resolve_checked(key)
    art = project.artworks.get(key)
    if art.area:
        return photo_source.frame_quad(art, project.areas.resolve_checked(art.area))
    if art.root_placed and art.canvas_frame:
        return art.canvas_frame
    raise ValueError("Place the photo on the canvas before using it in Graph")


def image_source(project, key):
    """Return an immutable asset path and the pixel-affecting inputs for caching."""
    frame = None
    if key in project.areas:
        area = project.areas.get(key)
        if not (area.background or {}).get("asset"):
            raise ValueError("Choose an image or a paper with a background image")
        bg = paper_background.Background.model_validate(area.background)
        crop = bg.model_dump(exclude={"dim"})
        asset = bg.asset
        stack = area.effects
    elif key in project.artworks and project.artworks.get(key).kind == "photo":
        art = project.artworks.get(key)
        member = art.members[0]
        asset, crop = member.asset, None
        opts = photo_source.options(member.photo_options)
        frame = {k:opts[k] for k in ("frame","zoom","offset_x","offset_y")}
        stack = art.effects
    else:
        raise ValueError("Choose a photo for the Photo input")
    size = [round(n*25.4,7) for n in quad_mean_extent(image_quad(project, key))]
    if min(size) <= 0:
        raise ValueError("The image needs a positive width and height")
    config = dict(size=size,crop=crop,frame=frame,
                  stack=[e for e in effects.validate_stack(stack) if e["enabled"]])
    return photo_source.asset_path(project.path,asset), json.dumps(config,sort_keys=True)


def _frame(image, size, options):
    w,h = size
    framed = photo_source.FramedImage(image.convert("L"), w,h, {**photo_source.DEFAULTS, **options})
    scale = max(image.size)/max(size)
    width,height = (max(1,round(d*scale)) for d in size)
    sx,sy = image.width/framed.w,image.height/framed.h
    return image.transform((width,height),Image.Transform.AFFINE,
                           (w/width*sx,0,-framed.x*sx,0,h/height*sy,-framed.y*sy),
                           Image.Resampling.BILINEAR)


def _sample(src, u, v):
    h,w = src.shape[:2]
    outside = (u<0)|(u>1)|(v<0)|(v>1)
    x,y = np.clip(u*w-.5,0,w-1),np.clip(v*h-.5,0,h-1)
    i,j = x.astype(int),y.astype(int)
    right,bottom = np.minimum(i+1,w-1),np.minimum(j+1,h-1)
    fx,fy = (x-i)[...,None],(y-j)[...,None]
    a = src[j,i]*(1-fx)+src[j,right]*fx
    b = src[bottom,i]*(1-fx)+src[bottom,right]*fx
    return np.where(outside[...,None],0,a*(1-fy)+b*fy)


def _glass_columns(u,width,pitch,fx,pixels):
    gap,n = fx["gap_mm"],fx["ior"]
    r = .65*pitch
    columns = []
    for offset in (-.25,.25):
        ray = u + offset/pixels
        x = (ray*width)%pitch-pitch/2
        normal = np.arcsin(x/r)
        depth = 1.5 + np.sqrt(r*r-x*x)-math.sqrt(r*r-(pitch/2)**2)
        spread = min(.004,(n-1)*.02)
        for i,eta in enumerate((n-spread,n,n+spread)):
            inside = np.arcsin(np.sin(normal)/eta)-normal
            out = np.arcsin(eta*np.sin(inside))
            shift = (depth*np.tan(inside)+gap*np.tan(out))/width
            source_u = ray+shift
            xpix = np.clip(source_u*pixels-.5,0,pixels-1)
            left = xpix.astype(int)
            columns.append((i,left,np.minimum(left+1,pixels-1),xpix-left,(source_u>=0)&(source_u<=1)))
    return columns


def _glass(rows, columns):
    # All scan lines see the same cylindrical surface. Share the ray lookup.
    total = np.zeros(rows.shape,np.float32)
    for start in (0,3):
        alpha = np.zeros(rows.shape[:2],np.float32)
        for channel,left,right,frac,inside in columns[start:start+3]:
            total[...,channel] += inside*(rows[:,left,channel]*(1-frac)+rows[:,right,channel]*frac)
            cov = inside*(rows[:,left,3]*(1-frac)+rows[:,right,3]*frac)
            np.maximum(alpha,cov,out=alpha)
        total[...,3] += alpha
    return total*.5


def _apply(image, fx, width_mm, height_mm):
    kind = fx["type"]
    if kind=="fluted_glass":
        pitches = axis_pitches(fx,width_mm,height_mm)
        if fx["ior"]==1 or not any(pitches):
            return image
        src = np.asarray(image.convert("RGBa"))
        for axis,(extent,pitch) in enumerate(zip((width_mm,height_mm),pitches)):
            if not pitch:
                continue
            rows = src if axis==0 else src.swapaxes(0,1)
            pixels = rows.shape[1]
            columns = _glass_columns((np.arange(pixels)+.5)/pixels,extent,pitch,fx,pixels)
            result = np.empty_like(rows)
            for top in range(0,len(rows),32):
                result[top:top+32] = np.rint(_glass(rows[top:top+32],columns))
            src = result if axis==0 else result.swapaxes(0,1)
        return Image.frombytes("RGBa",image.size,src.tobytes()).convert("RGBA")
    src = np.asarray(image.convert("RGBa"))
    height,width = src.shape[:2]
    out = np.empty_like(src)
    u = (np.arange(width)[None,:]+.5)/width
    if kind=="perlin":
        rng = random.Random(fx["seed"])
        nx,ny = (effects._noise_field(rng, vectorized=True) for _ in range(2))
    if kind=="grid":
        order = np.array(fx["order"]).reshape(fx["rows"],fx["cols"])
    for top in range(0,height,32):
        v = (np.arange(top,min(top+32,height))[:,None]+.5)/height
        if kind=="crop":
            inside = (u>=fx["left"])&(u<=fx["right"])&(v>=fx["top"])&(v<=fx["bottom"])
            tile = src[top:top+len(v)]*inside[...,None]
        elif kind=="grid":
            x,y = u*fx["cols"],v*fx["rows"]
            i,j = x.astype(int),y.astype(int)
            cell = order[j,i]
            tile = _sample(src,(cell%fx["cols"]+x-i)/fx["cols"],
                            (cell//fx["cols"]+y-j)/fx["rows"])
        elif kind=="warp":
            phase = math.tau*fx["waves"]
            if fx["axis"]=="x":
                tile = _sample(src,u-fx["amount"]*np.sin(v*phase),v)
            else:
                tile = _sample(src,u,v-fx["amount"]*np.sin(u*phase))
        elif kind=="perlin":
            x,y = u*width_mm/fx["scale_mm"],v*height_mm/fx["scale_mm"]
            tile = _sample(src,u-nx(x,y)*fx["amplitude_x_mm"]/width_mm,
                           v-ny(x,y)*fx["amplitude_y_mm"]/height_mm)
        else:
            raise ValueError(f"Unsupported image effect: {kind}")
        out[top:top+len(v)] = np.rint(tile).astype(np.uint8)
    return Image.frombytes("RGBa",image.size,out.tobytes()).convert("RGBA")


@lru_cache(maxsize=4)
def render(path, settings, background="white"):
    cfg = json.loads(settings)
    if cfg.get("graph_effects"):
        fx = cfg["graph_effects"].pop()
        if not cfg["graph_effects"]:
            del cfg["graph_effects"]
        previous = render(path, json.dumps(cfg, sort_keys=True), background)
        return _apply(previous, fx, *cfg["size"])
    if cfg["crop"]:
        bg = paper_background.Background.model_validate(cfg["crop"])
        source = path if bg.corners==paper_background.FULL and not bg.rotation else BytesIO(paper_background.rectify(path,bg))
        with Image.open(source) as image:
            raster = image.convert("RGBA")
    else:
        raster = _frame(photo_source.decode(path, background=background)[0].convert("RGBA"),cfg["size"],cfg["frame"])
    for fx in cfg["stack"]:
        raster = _apply(raster,fx,*cfg["size"])
    return raster


def brightness(source,x,y):
    if not (0<=x<=1 and 0<=y<=1):
        raise ValueError("Photo X and Y must be between 0 and 1")
    image = render(*source)
    r,g,b,a = image.getpixel((round(x*(image.width-1)),round(y*(image.height-1))))
    return (1-a/255) + a*(.299*r+.587*g+.114*b)/255**2


def png(project, key):
    stream = BytesIO()
    render(*image_source(project,key)).save(stream,format="PNG")
    return stream.getvalue()
