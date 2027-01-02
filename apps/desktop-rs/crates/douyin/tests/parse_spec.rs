//! Port of `tests/unit/parse.test.ts` and `tests/unit/response-policy.test.ts`
//! assertions (same inputs / outcomes as the TypeScript specification).

use mylike_core::{safe_media_url, AppError};
use mylike_douyin::parse::{
    numeric_id, parse_comment_page, parse_danmaku, parse_favorite_folder, parse_favorite_folders,
    parse_favorite_state, parse_favorites_page, parse_identity, parse_liked_page, parse_media,
    parse_mix_list, parse_mix_page, parse_response, parse_work, parse_work_mix,
    safe_media_url_value,
};
use mylike_douyin::response_policy::{assert_detail_response, ResponseContext};
use serde_json::{json, Value};

fn err_code<T: std::fmt::Debug>(result: Result<T, AppError>) -> &'static str {
    result.expect_err("expected error").code
}

fn ctx(operation: &str) -> ResponseContext {
    ResponseContext {
        operation: mylike_douyin::Operation::parse(operation),
        work_id: None,
        action: None,
    }
}

#[test]
fn accepts_null_collection_arrays_only_with_explicit_success_and_terminal_marker() {
    for value in [Value::Null] {
        let data =
            json!({ "status_code": 0, "has_more": 0, "aweme_list": value, "collects_list": value });
        assert_eq!(
            parse_favorites_page(&data, false).unwrap(),
            json!({ "items": [], "cursor": "0", "hasMore": false, "skipped": [], "received": 0 })
        );
        assert_eq!(
            parse_favorite_folders(&data, false).unwrap(),
            json!({ "folders": [], "cursor": "0", "hasMore": false })
        );
        for bad in [
            json!({ "status_code": null, "has_more": 0, "aweme_list": null, "collects_list": null }),
            json!({ "status_code": 8, "has_more": 0, "aweme_list": null, "collects_list": null }),
            json!({ "status_code": 0, "has_more": null, "aweme_list": null, "collects_list": null }),
            json!({ "status_code": 0, "has_more": 1, "cursor": "123", "aweme_list": null, "collects_list": null }),
            json!({ "status_code": 0, "has_more": 0, "aweme_list": {}, "collects_list": {} }),
        ] {
            assert!(parse_favorites_page(&bad, false).is_err());
            assert!(parse_favorite_folders(&bad, false).is_err());
        }
        assert!(parse_liked_page(&data, false).is_err());
    }
    // Omitted arrays behave like null for the collection endpoints.
    let omitted = json!({ "status_code": 0, "has_more": 0 });
    assert_eq!(
        parse_favorites_page(&omitted, false).unwrap()["received"],
        json!(0)
    );
    assert_eq!(
        parse_favorite_folders(&omitted, false).unwrap()["folders"],
        json!([])
    );
}

#[test]
fn favorite_state_folder_ids_and_big_ids() {
    let state = parse_favorite_state(
        &json!({ "aweme_detail": { "aweme_id": "123", "collect_stat": "1", "aweme_type": 68 } }),
        "123",
    )
    .unwrap();
    assert_eq!(state["collected"], json!(true));
    assert_eq!(state["type"], json!("68"));
    assert_eq!(state["work"]["id"], json!("123"));

    let error =
        parse_favorite_state(&json!({ "aweme_detail": { "aweme_id": "123" } }), "123").unwrap_err();
    assert!(error.message.contains("明确的收藏状态"));
    let error = parse_favorite_state(
        &json!({ "aweme_detail": { "aweme_id": "124", "collect_stat": 1 } }),
        "123",
    )
    .unwrap_err();
    assert!(error.message.contains("目标作品"));

    let data = parse_response(
        r#"{"status_code":0,"has_more":0,"collects_list":[{"collects_id":9007199254740993999,"collects_id_str":"9007199254740993999","collects_name":"旅行","status":0}]}"#,
        200,
        &ResponseContext::default(),
    )
    .unwrap();
    let folders = parse_favorite_folders(&data, false).unwrap();
    assert_eq!(folders["folders"][0]["id"], json!("9007199254740993999"));
    assert_eq!(folders["folders"][0]["private"], json!(true));
}

#[test]
fn comment_pages_attachments_and_boundaries() {
    let page = parse_comment_page(
        &json!({
            "status_code": 0,
            "comments": [{
                "cid": "9007199254740993999",
                "aweme_id": "123",
                "text": [{ "text": "第一段" }, { "text": "第二段" }],
                "user": { "nickname": "评论用户", "avatar_thumb": { "url_list": ["https://p3.douyinpic.com/avatar.webp"] } },
                "image_list": [{ "url_list": ["https://p3.douyinpic.com/comment.webp", "https://untrusted.invalid/comment.webp"] }],
                "create_time": 1_700_000_000,
                "digg_count": "4",
                "reply_comment_total": 2
            }],
            "cursor": "9007199254740994000",
            "has_more": 1
        }),
        "123",
        "0",
    )
    .unwrap();
    assert_eq!(page["nextCursor"], json!("9007199254740994000"));
    assert_eq!(page["items"][0]["id"], json!("9007199254740993999"));
    assert_eq!(page["items"][0]["text"], json!("第一段第二段"));
    assert_eq!(page["items"][0]["author"], json!("评论用户"));
    assert_eq!(
        page["items"][0]["avatarUrl"],
        json!("https://p3.douyinpic.com/avatar.webp")
    );
    assert_eq!(
        page["items"][0]["attachments"],
        json!([[{ "url": "https://p3.douyinpic.com/comment.webp", "type": "image" }]])
    );
    assert_eq!(page["items"][0]["publishedAt"], json!(1_700_000_000));
    assert_eq!(page["items"][0]["likes"], json!(4));
    assert_eq!(page["items"][0]["replies"], json!(2));

    let error = parse_comment_page(
        &json!({ "comments": [{ "cid": "1", "aweme_id": "456" }], "cursor": "2", "has_more": 1 }),
        "123",
        "0",
    )
    .unwrap_err();
    assert!(error.message.contains("当前作品"));
    assert!(parse_comment_page(
        &json!({ "comments": [], "cursor": "0", "has_more": 1 }),
        "123",
        "0"
    )
    .is_err());
    assert_eq!(
        parse_comment_page(
            &json!({ "status_code": 0, "comments": null, "cursor": "0", "has_more": 0 }),
            "123",
            "0"
        )
        .unwrap(),
        json!({ "items": [], "nextCursor": null })
    );
}

#[test]
fn cursors_are_never_rewound_on_nonterminal_pages() {
    for cursor in [Value::Null] {
        assert!(parse_liked_page(
            &json!({ "aweme_list": [{ "aweme_id": "123" }], "has_more": 1, "max_cursor": cursor }),
            false
        )
        .is_err());
        assert!(parse_favorites_page(
            &json!({ "aweme_list": [{ "aweme_id": "123" }], "has_more": 1, "cursor": cursor }),
            false
        )
        .is_err());
        assert!(parse_favorite_folders(
            &json!({ "collects_list": [{ "collects_id": "456" }], "has_more": 1, "cursor": cursor }),
            false
        )
        .is_err());
    }
    for cursor in ["0", "00", "bad"] {
        assert!(parse_liked_page(
            &json!({ "aweme_list": [{ "aweme_id": "123" }], "has_more": 1, "max_cursor": cursor }),
            false
        )
        .is_err());
        assert!(parse_favorites_page(
            &json!({ "aweme_list": [{ "aweme_id": "123" }], "has_more": 1, "cursor": cursor }),
            false
        )
        .is_err());
        assert!(parse_favorite_folders(
            &json!({ "collects_list": [{ "collects_id": "456" }], "has_more": 1, "cursor": cursor }),
            false
        )
        .is_err());
    }
    assert_eq!(
        parse_liked_page(&json!({ "aweme_list": [], "has_more": 0 }), false).unwrap()["cursor"],
        json!("0")
    );
    assert_eq!(
        parse_favorite_folders(&json!({ "collects_list": [], "has_more": 0 }), false).unwrap()
            ["cursor"],
        json!("0")
    );
}

#[test]
fn preserves_raw_64_bit_ids_and_cursors() {
    let data = parse_response(
        r#"{"status_code":0,"aweme_list":[{"aweme_id":7381234567890123456,"desc":"a"}],"max_cursor":7381234567890123457,"has_more":1}"#,
        200,
        &ctx("likes"),
    )
    .unwrap();
    let page = parse_liked_page(&data, false).unwrap();
    assert_eq!(page["items"][0]["id"], json!("7381234567890123456"));
    assert_eq!(page["cursor"], json!("7381234567890123457"));
}

#[test]
fn article_captions_and_titles() {
    let article = json!({
        "article_title": "我不觉得我如今的下场有什么好遗憾的",
        "article_content": json!({ "markdown": "正文内容" }).to_string()
    })
    .to_string();
    let work = parse_work(&json!({
        "aweme_id": "7702225379020499323",
        "desc": "",
        "article_info": article
    }))
    .unwrap();
    assert_eq!(work["title"], json!("我不觉得我如今的下场有什么好遗憾的"));
    assert_eq!(
        parse_work(
            &json!({ "aweme_id": "123", "desc": [{ "text": "第一段" }, { "text": "第二段" }] })
        )
        .unwrap()["title"],
        json!("第一段第二段")
    );
    assert_eq!(
        parse_work(&json!({ "aweme_id": "124", "share_info": { "share_title": "分享标题" } }))
            .unwrap()["title"],
        json!("分享标题")
    );
    let media = parse_media(&json!({
        "aweme_detail": {
            "aweme_id": "7702225379020499323",
            "article_info": json!({
                "article_title": "标题",
                "article_content": json!({ "markdown": "第一段\n\n第二段" }).to_string()
            }).to_string()
        }
    }))
    .unwrap();
    assert_eq!(media["caption"], json!("第一段\n\n第二段"));
}

#[test]
fn article_title_wins_over_hashtag_only_desc() {
    let make = |id: &str, desc: &str, title: &str| {
        parse_work(&json!({
            "aweme_id": id,
            "aweme_type": 163,
            "desc": desc,
            "article_info": json!({
                "article_title": title,
                "article_content": json!({ "markdown": "正文内容" }).to_string()
            }).to_string()
        }))
        .unwrap()
    };
    let work = make(
        "7629051603413092851",
        "#法师 #杨玉环 #国服 #心态好一切都好",
        "中单心得答疑解惑2",
    );
    assert_eq!(work["title"], json!("中单心得答疑解惑2"));
    assert_eq!(work["mediaType"], json!("text"));
    let fallback = make("7629051603413092852", "只有标签 #标签", "");
    assert_eq!(fallback["title"], json!("只有标签 #标签"));
}

#[test]
fn durations_author_ids_profile_links_digg_count_and_types() {
    let duration = |value: Value| parse_work(&value).unwrap()["durationMs"].clone();
    assert_eq!(
        duration(json!({ "aweme_id": "123", "duration": 60000 })),
        json!(60000)
    );
    assert_eq!(
        duration(json!({ "aweme_id": "124", "duration": "90000" })),
        json!(90000)
    );
    assert_eq!(
        duration(json!({ "aweme_id": "125", "duration": "unknown" })),
        json!(0)
    );
    assert_eq!(
        duration(json!({ "aweme_id": "126", "video": { "duration": 30000 } })),
        json!(30000)
    );
    assert_eq!(
        duration(json!({ "aweme_id": "127", "duration": 0, "video": { "duration": 45000 } })),
        json!(45000)
    );
    assert_eq!(
        duration(
            json!({ "aweme_id": "128", "duration": "unknown", "video": { "duration": 50000 } })
        ),
        json!(50000)
    );

    let work = parse_work(&json!({
        "aweme_id": "123",
        "author": { "nickname": "作者", "sec_uid": "MS4wLjABAAAA_example-123" }
    }))
    .unwrap();
    assert_eq!(work["author"], json!("作者"));
    assert_eq!(work["authorId"], json!("MS4wLjABAAAA_example-123"));
    assert_eq!(
        work["authorUrl"],
        json!("https://www.douyin.com/user/MS4wLjABAAAA_example-123")
    );
    let invalid = parse_work(&json!({
        "aweme_id": "124",
        "author": { "nickname": "作者", "sec_uid": "bad id" }
    }))
    .unwrap();
    assert_eq!(invalid["authorId"], Value::Null);
    assert_eq!(
        parse_work(&json!({ "aweme_id": "124", "author": { "profile_url": "https://www.douyin.com/user/external-link" } }))
            .unwrap()["authorUrl"],
        json!("https://www.douyin.com/user/external-link")
    );
    assert_eq!(
        parse_work(&json!({ "aweme_id": "125", "author": { "profile_url": "https://example.com/user/nope" } }))
            .unwrap()["authorUrl"],
        Value::Null
    );

    let digg = |value: Value| parse_work(&value).unwrap()["diggCount"].clone();
    assert_eq!(
        digg(json!({ "aweme_id": "123", "statistics": { "digg_count": 4567 } })),
        json!(4567)
    );
    assert_eq!(
        digg(json!({ "aweme_id": "124", "statistics": { "digg_count": "4567" } })),
        json!(4567)
    );
    assert_eq!(
        digg(json!({ "aweme_id": "125", "digg_count": 12 })),
        json!(12)
    );
    assert_eq!(
        digg(json!({ "aweme_id": "126", "statistics": { "digg_count": 0 } })),
        json!(0)
    );
    assert_eq!(digg(json!({ "aweme_id": "127" })), Value::Null);
    assert_eq!(
        digg(json!({ "aweme_id": "128", "statistics": { "digg_count": "unknown" } })),
        Value::Null
    );

    let article = parse_liked_page(
        &json!({
            "aweme_list": [{ "aweme_id": "7702225379020499323", "article_info": json!({ "article_title": "仅有文章标题" }).to_string() }],
            "has_more": 0, "max_cursor": "0"
        }),
        false,
    )
    .unwrap();
    assert_eq!(article["items"][0]["mediaType"], json!("text"));
    assert_eq!(
        parse_work(&json!({ "aweme_id": "1", "aweme_type": 163, "desc": "短摘要 #tag" })).unwrap()
            ["mediaType"],
        json!("text")
    );
    assert_eq!(
        parse_work(&json!({ "aweme_id": "2", "aweme_type": "68", "images": [{ "url_list": ["https://p3.douyinpic.com/a.jpg"] }] })).unwrap()["mediaType"],
        json!("gallery")
    );
    assert_eq!(
        parse_work(&json!({ "aweme_id": "3", "aweme_type": "55", "video": { "cover": { "url_list": ["https://p3.douyinpic.com/b.jpg"] } } })).unwrap()["mediaType"],
        json!("video")
    );
    let raw_type = parse_work(&json!({ "aweme_id": "2", "aweme_type": "68" })).unwrap();
    assert_eq!(raw_type["awemeType"], json!(68));
    assert_eq!(
        parse_work(&json!({ "aweme_id": "4" })).unwrap()["awemeType"],
        Value::Null
    );
}

#[test]
fn response_classification_auth_verification_rate_and_paging() {
    assert_eq!(
        err_code(parse_response(r#"{"status_code":8}"#, 200, &ctx("likes"))),
        "UPSTREAM_RISK_CONTROL"
    );
    assert!(parse_liked_page(&json!({ "aweme_list": [] }), false).is_err());
    assert!(parse_liked_page(
        &json!({ "aweme_list": [], "has_more": true, "max_cursor": "1" }),
        false
    )
    .is_err());
    assert_eq!(
        parse_liked_page(
            &json!({ "aweme_list": [], "has_more": false, "max_cursor": "0" }),
            false
        )
        .unwrap()["hasMore"],
        json!(false)
    );
    let error = parse_response(
        r#"{"status_code":9,"status_msg":"请完成安全验证"}"#,
        200,
        &ResponseContext::default(),
    )
    .unwrap_err();
    assert!(error.message.contains("人工验证"));
    assert_eq!(
        parse_response(
            r#"{"status_code":0,"desc":"安全验证教学"}"#,
            200,
            &ResponseContext::default()
        )
        .unwrap()["status_code"],
        json!(0)
    );
    let error = parse_identity(&json!({ "status_code": 0 })).unwrap_err();
    assert!(error.message.contains("登录"));
    let error = parse_response(
        "<html>verification</html>",
        200,
        &ResponseContext::default(),
    )
    .unwrap_err();
    assert!(error.message.contains("人工验证"));
    let error = parse_response("{broken", 200, &ResponseContext::default()).unwrap_err();
    assert!(error.message.contains("JSON"));
    let error = parse_response("{}", 429, &ctx("favorites")).unwrap_err();
    assert!(error.message.contains("限流"));
}

#[test]
fn allow_empty_traversal_is_opt_in() {
    let empty = json!({ "aweme_list": [], "has_more": 1, "max_cursor": "9007199254740993988" });
    assert_eq!(
        parse_liked_page(&empty, true).unwrap(),
        json!({ "items": [], "hasMore": true, "cursor": "9007199254740993988" })
    );
    assert!(parse_liked_page(&empty, false)
        .unwrap_err()
        .message
        .contains("空"));
    assert!(parse_favorites_page(&empty, false)
        .unwrap_err()
        .message
        .contains("空"));
    for cursor in [Value::Null, json!("0"), json!(0)] {
        let mut data = empty.clone();
        data["max_cursor"] = cursor;
        assert!(parse_liked_page(&data, true)
            .unwrap_err()
            .message
            .contains("空"));
    }
    let mut bad = empty.clone();
    bad["max_cursor"] = json!("bad");
    assert!(parse_liked_page(&bad, true)
        .unwrap_err()
        .message
        .contains("无效"));
}

#[test]
fn safe_media_url_host_boundaries() {
    for ok in [
        "https://v.example.douyinvod.com/test.webm",
        "https://sf11-cdn-tos.douyinstatic.com/obj/ies-music/test.mp3",
    ] {
        assert!(safe_media_url(ok).is_some());
        assert!(safe_media_url_value(&json!(ok)).is_some());
    }
    assert!(
        safe_media_url("https://sf11-cdn-tos.douyinstatic.com.attacker.test/test.mp3").is_none()
    );
    for bad in [
        "javascript:alert(1)",
        "http://v.douyinvod.com/a",
        "https://douyinvod.com.evil.test/a",
        "https://evil.test/?douyin.com",
        "https://user:pass@v.douyinvod.com/a",
    ] {
        assert!(safe_media_url_value(&json!(bad)).is_none(), "{bad}");
    }
}

#[test]
fn covers_media_music_danmaku_and_chapters() {
    assert_eq!(
        parse_work(&json!({ "aweme_id": "123", "video": { "dynamic_cover": { "url_list": ["https://a.douyinpic.com/dynamic.jpg"] } } })).unwrap()["coverUrl"],
        json!("https://a.douyinpic.com/dynamic.jpg")
    );
    assert_eq!(
        parse_work(&json!({ "aweme_id": "124", "video": { "ai_dynamic_cover": { "url_list": ["https://a.douyinpic.com/ai.jpg"] } } })).unwrap()["coverUrl"],
        json!("https://a.douyinpic.com/ai.jpg")
    );

    let media = parse_media(&json!({
        "aweme_detail": {
            "aweme_id": "123",
            "video": {
                "play_addr_h264": { "url_list": ["https://a.douyinvod.com/h264"] },
                "play_addr": { "url_list": ["https://a.douyinvod.com/other"] }
            },
            "images": [
                { "url_list": ["https://a.douyinpic.com/1"] },
                { "url_list": ["https://a.douyinpic.com/2"], "video": { "play_addr": { "url_list": ["https://a.douyinvod.com/live"] } } }
            ]
        }
    }))
    .unwrap();
    assert_eq!(media["images"][0]["liveUrl"], Value::Null);
    assert_eq!(
        media["images"][1]["liveUrl"],
        json!("https://a.douyinvod.com/live")
    );
    assert_eq!(media["videos"][0], json!("https://a.douyinvod.com/h264"));

    let gallery_detail = json!({
        "aweme_id": "123",
        "images": [
            { "display_image": { "url_list": ["https://a.douyinpic.com/display.jpg"] } },
            { "origin_image": { "url_list": ["https://a.douyinpic.com/origin.jpg"] } }
        ]
    });
    let work = parse_work(&gallery_detail).unwrap();
    assert_eq!(
        work["coverUrl"],
        json!("https://a.douyinpic.com/display.jpg")
    );
    assert_eq!(work["mediaType"], json!("gallery"));
    let gallery_media = parse_media(&json!({ "aweme_detail": gallery_detail })).unwrap();
    assert_eq!(
        gallery_media["images"][0]["url"],
        json!("https://a.douyinpic.com/display.jpg")
    );
    assert_eq!(
        gallery_media["images"][1]["url"],
        json!("https://a.douyinpic.com/origin.jpg")
    );

    let fallback_music = parse_media(&json!({
        "aweme_detail": {
            "aweme_id": "123",
            "video": { "play_addr": { "url_list": ["https://sf26-sign.douyinstatic.com/bgm.m4a"] } },
            "images": [{ "url_list": ["https://a.douyinpic.com/1"] }]
        }
    }))
    .unwrap();
    assert_eq!(
        fallback_music["music"],
        json!("https://sf26-sign.douyinstatic.com/bgm.m4a")
    );
    let with_music = parse_media(&json!({
        "aweme_detail": {
            "aweme_id": "124",
            "video": { "play_addr": { "url_list": ["https://a.douyinvod.com/stream"] } },
            "images": [{ "url_list": ["https://a.douyinpic.com/1"] }],
            "music": { "play_url": { "url_list": ["https://a.douyinstatic.com/music.mp3"] } }
        }
    }))
    .unwrap();
    assert_eq!(
        with_music["music"],
        json!("https://a.douyinstatic.com/music.mp3")
    );
    let video_work = parse_media(&json!({
        "aweme_detail": { "aweme_id": "125", "video": { "play_addr": { "url_list": ["https://a.douyinvod.com/video"] } } }
    }))
    .unwrap();
    assert_eq!(video_work["music"], Value::Null);

    let dm = parse_media(&json!({
        "aweme_detail": {
            "aweme_id": "123",
            "authentication_token": "token-1",
            "danmaku_control": { "enable_danmaku": true, "danmaku_cnt": 8855 },
            "video": { "duration": 91_818_000, "play_addr": { "url_list": ["https://a.douyinvod.com/v"] } }
        }
    }))
    .unwrap();
    assert_eq!(
        dm["danmaku"],
        json!({ "count": 8855, "enabled": true, "token": "token-1", "durationMs": 91_818_000 })
    );
    let without_token = parse_media(&json!({
        "aweme_detail": { "aweme_id": "123", "danmaku_control": { "danmaku_cnt": 1 } }
    }))
    .unwrap();
    assert_eq!(without_token["danmaku"], Value::Null);

    let chapters = parse_media(&json!({
        "aweme_detail": {
            "aweme_id": "123",
            "duration": 180_000,
            "chapter_abstract": "全片章节总结",
            "chapter_list": [
                { "timestamp": 52_000, "desc": "第二章", "detail": "章节详细介绍" },
                { "timestamp": 500, "desc": "引言", "detail": "开场说明" },
                { "timestamp": 52_000, "desc": "重复时间" },
                { "timestamp": -1, "desc": "负时间" },
                { "timestamp": 180_000, "desc": "超出时长" },
                { "timestamp": "bad", "desc": "无效时间" },
                { "timestamp": 10_000, "desc": "" }
            ]
        }
    }))
    .unwrap();
    assert_eq!(
        chapters["chapters"],
        json!([
            { "timeMs": 500, "title": "引言", "detail": "开场说明" },
            { "timeMs": 52_000, "title": "第二章", "detail": "章节详细介绍" }
        ])
    );
    assert_eq!(chapters["chapterOverview"], json!("全片章节总结"));
    assert!(
        parse_media(&json!({ "aweme_detail": { "aweme_id": "124" } }))
            .unwrap()
            .get("chapters")
            .is_none()
    );
}

#[test]
fn danmaku_window_sorting_and_validation() {
    let page = parse_danmaku(
        &json!({
            "danmaku_list": [
                { "danmaku_id": "9001", "item_id": "123", "offset_time": 5000, "text": "  第二 条  ", "extra": { "style_list": [{ "color": "#FF0000" }] } },
                { "danmaku_id": "9002", "item_id": "123", "offset_time": 1000, "text": "第一条" },
                { "danmaku_id": "9003", "item_id": "123", "offset_time": "bad", "text": "跳过" },
                { "danmaku_id": "9004", "item_id": "123", "offset_time": 3000, "text": "   " }
            ],
            "total": 4
        }),
        "123",
        0,
        32_000,
    )
    .unwrap();
    assert_eq!(
        page,
        json!({
            "items": [
                { "id": "9002", "timeMs": 1000, "text": "第一条", "color": null },
                { "id": "9001", "timeMs": 5000, "text": "第二 条", "color": "#ff0000" }
            ],
            "start": 0, "end": 32_000, "total": 4
        })
    );
    assert_eq!(
        parse_danmaku(
            &json!({ "danmaku_list": null, "total": 0 }),
            "123",
            0,
            32_000
        )
        .unwrap(),
        json!({ "items": [], "start": 0, "end": 32_000, "total": 0 })
    );
    assert!(parse_danmaku(&json!({ "danmaku_list": {} }), "123", 0, 32_000).is_err());
    assert!(parse_danmaku(
        &json!({ "danmaku_list": [{ "danmaku_id": "1", "item_id": "999", "offset_time": 0, "text": "x" }] }),
        "123",
        0,
        32_000
    )
    .is_err());
}

#[test]
fn mix_pages_starred_list_and_work_mix() {
    let data = json!({
        "status_code": 0,
        "has_more": 1,
        "cursor": "20",
        "mix_info": { "mix_id": "7300000000000000001", "mix_name": "健身合集", "author": { "nickname": "作者甲" } },
        "aweme_list": [
            { "aweme_id": "111", "desc": "第一条", "author": { "nickname": "作者甲" }, "video": { "cover": { "url_list": ["https://p3.douyinpic.com/a.jpg"] } } },
            null
        ]
    });
    let page = parse_mix_page(&data, "7300000000000000001", false).unwrap();
    assert_eq!(
        page["mix"],
        json!({ "id": "7300000000000000001", "name": "健身合集", "author": "作者甲" })
    );
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["items"][0]["id"], json!("111"));
    assert_eq!(page["skipped"], json!([{ "position": 2 }]));
    assert_eq!(page["cursor"], json!("20"));
    assert_eq!(page["received"], json!(2));

    let mismatch = parse_mix_page(
        &{
            let mut d = data.clone();
            d["mix_info"]["mix_id"] = json!("7300000000000000002");
            d
        },
        "7300000000000000001",
        false,
    )
    .unwrap_err();
    assert!(mismatch.message.contains("不一致"));
    assert!(parse_mix_page(
        &{
            let mut d = data.clone();
            d["has_more"] = Value::Null;
            d
        },
        "7300000000000000001",
        false
    )
    .is_err());
    assert!(parse_mix_page(
        &{
            let mut d = data.clone();
            d["aweme_list"] = Value::Null;
            d
        },
        "7300000000000000001",
        false
    )
    .is_err());
    assert!(parse_mix_page(
        &{
            let mut d = data.clone();
            d["aweme_list"] = json!([]);
            d
        },
        "7300000000000000001",
        false
    )
    .is_err());
    assert_eq!(
        parse_mix_page(
            &json!({ "status_code": 0, "has_more": 0, "aweme_list": null }),
            "7300000000000000001",
            false
        )
        .unwrap(),
        json!({ "mix": null, "items": [], "cursor": "0", "hasMore": false, "skipped": [], "received": 0 })
    );
    assert_eq!(
        parse_mix_page(
            &json!({ "status_code": 0, "has_more": 1, "cursor": "40", "aweme_list": [] }),
            "7300000000000000001",
            true
        )
        .unwrap()["cursor"],
        json!("40")
    );

    let fallback = parse_mix_page(
        &json!({
            "status_code": 0, "has_more": 0, "cursor": "0",
            "mix_info": { "mix_id": "7300000000000000001" },
            "aweme_list": [
                { "aweme_id": "111", "desc": "第一条", "mix_info": { "mix_id": "7300000000000000001", "mix_name": "作品里的合集名" } },
                { "aweme_id": "112", "desc": "第二条", "mix_info": { "mix_id": "7300000000000000002", "mix_name": "别的合集", "author": { "nickname": "作者乙" } } }
            ]
        }),
        "7300000000000000001",
        false,
    )
    .unwrap();
    assert_eq!(
        fallback["mix"],
        json!({ "id": "7300000000000000001", "name": "作品里的合集名", "author": "" })
    );

    let list = parse_mix_list(
        &json!({
            "status_code": 0, "has_more": 1, "cursor": 12,
            "mix_infos": [
                { "mix_id": "7300000000000000101", "mix_name": "示例合集", "author": { "nickname": "示例作者" }, "cover_url": { "url_list": ["https://p3-pc.douyinpic.com/obj/cover.jpeg"] }, "statis": { "updated_to_episode": 12, "play_vv": 1024 } },
                { "mix_id": "not-an-id", "mix_name": "坏数据" },
                { "mix_id": "7300000000000000101", "mix_name": "重复条目" },
                { "mix_id": "7300000000000000102", "mix_name": "" }
            ]
        }),
        false,
    )
    .unwrap();
    assert_eq!(list["hasMore"], json!(true));
    assert_eq!(list["cursor"], json!("12"));
    assert_eq!(
        list["mixes"],
        json!([
            { "mixId": "7300000000000000101", "title": "示例合集", "author": "示例作者", "coverUrl": "https://p3-pc.douyinpic.com/obj/cover.jpeg", "episodeCount": 12, "playCount": 1024 },
            { "mixId": "7300000000000000102", "title": "合集 000102", "author": "", "coverUrl": null, "episodeCount": 0, "playCount": 0 }
        ])
    );
    assert!(parse_mix_list(&json!({ "status_code": 0, "mix_infos": [] }), false).is_err());
    assert!(parse_mix_list(
        &json!({ "status_code": 0, "has_more": 0, "mix_infos": {} }),
        false
    )
    .is_err());
    assert!(parse_mix_list(
        &json!({ "status_code": 0, "has_more": 1, "cursor": 0, "mix_infos": [] }),
        false
    )
    .is_err());
    assert_eq!(
        parse_mix_list(
            &json!({ "status_code": 0, "has_more": 0, "mix_infos": null }),
            false
        )
        .unwrap(),
        json!({ "mixes": [], "cursor": "0", "hasMore": false })
    );

    let work_id = "7339921738781723958";
    assert_eq!(
        parse_work_mix(
            &json!({ "status_code": 0, "aweme_detail": { "aweme_id": work_id, "desc": "作品", "mix_info": { "mix_id": "7300000000000000001", "mix_name": "健身合集", "author": { "nickname": "作者甲" } } } }),
            work_id
        )
        .unwrap(),
        json!({ "id": "7300000000000000001", "name": "健身合集", "author": "作者甲" })
    );
    assert_eq!(
        parse_work_mix(
            &json!({ "status_code": 0, "aweme_detail": { "aweme_id": work_id, "desc": "作品" } }),
            work_id
        )
        .unwrap(),
        Value::Null
    );
    assert_eq!(
        parse_work_mix(&json!({ "status_code": 0, "aweme_detail": { "aweme_id": work_id, "desc": "作品", "mix_info": { "mix_id": "bad" } } }), work_id).unwrap(),
        Value::Null
    );
    assert!(parse_work_mix(
        &json!({ "status_code": 0, "aweme_detail": { "aweme_id": "1" } }),
        work_id
    )
    .is_err());
}

#[test]
fn folder_and_numeric_id_spec() {
    assert_eq!(
        numeric_id(&json!("9007199254740993999")).unwrap(),
        "9007199254740993999"
    );
    assert!(numeric_id(&json!("bad")).is_err());
    let folder = parse_favorite_folder(&json!({
        "collects_id": 9007199254740993999u64,
        "collects_id_str": "9007199254740993999",
        "collects_name": "旅行",
        "status": 0
    }))
    .unwrap();
    assert_eq!(folder["id"], json!("9007199254740993999"));
    assert_eq!(folder["private"], json!(true));
    assert!(parse_favorite_folder(&json!({ "collects_id": "bad" })).is_err());
}

// ---- response-policy.test.ts ----

#[test]
fn detail_absence_only_unavailable_when_explained() {
    for filter_detail in [
        json!({ "aweme_id": "1", "filter_reason": "core_dep", "detail_msg": "" }),
        json!({ "aweme_id": "1", "filter_reason": "status_self_see" }),
        json!({ "aweme_id": "1", "filter_reason": "", "detail_msg": "" }),
        json!({ "filter_reason": "core_dep" }),
        json!({ "detail_msg": "作品不可访问" }),
    ] {
        let data =
            json!({ "status_code": 0, "aweme_detail": null, "filter_detail": filter_detail });
        assert_eq!(
            err_code(assert_detail_response(&data, "1")),
            "CONTENT_UNAVAILABLE"
        );
    }
    for aweme_detail in [Value::Null, json!({})] {
        let data = json!({ "status_code": 0, "aweme_detail": aweme_detail });
        assert_eq!(
            err_code(assert_detail_response(&data, "1")),
            "UPSTREAM_RISK_CONTROL"
        );
    }
    for filter_detail in [
        json!({ "aweme_id": "2", "filter_reason": "core_dep" }),
        json!({ "aweme_id": "bad", "filter_reason": "core_dep" }),
    ] {
        let data =
            json!({ "status_code": 0, "aweme_detail": null, "filter_detail": filter_detail });
        assert_eq!(
            err_code(assert_detail_response(&data, "1")),
            "UPSTREAM_CHANGED"
        );
    }
    for data in [
        json!({ "status_code": 0, "aweme_detail": [] }),
        json!({ "status_code": 0, "aweme_detail": "missing", "filter_detail": { "aweme_id": "1" } }),
        json!({ "status_code": 0, "aweme_detail": { "aweme_id": "2", "collect_stat": 1 } }),
    ] {
        assert_eq!(
            err_code(assert_detail_response(&data, "1")),
            "UPSTREAM_CHANGED"
        );
    }
}

#[test]
fn status_only_reads_vs_terminal_pages_and_write_acks() {
    for operation in ["likes", "favorites", "folders", "folderItems", "detail"] {
        for payload in [
            json!({ "status_code": 0 }),
            json!({ "status_code": 0, "extra": { "logid": "secret" }, "log_pb": { "impr_id": "private" } }),
        ] {
            let error = parse_response(&payload.to_string(), 200, &ctx(operation)).unwrap_err();
            assert_eq!(error.code, "UPSTREAM_RISK_CONTROL");
            assert_eq!(error.rule, Some("payload.bare_envelope"));
            assert!(!error.message.contains("secret"));
            assert!(!error.message.contains("private"));
        }
    }
    for operation in [
        "unlike",
        "favoriteRemove",
        "favoriteAdd",
        "favoriteFolderAdd",
        "favoriteFolderCreate",
        "self",
    ] {
        assert_eq!(
            parse_response(r#"{"status_code":0}"#, 200, &ctx(operation)).unwrap(),
            json!({ "status_code": 0 })
        );
    }
    let terminal = parse_favorites_page(
        &json!({ "status_code": 0, "has_more": 0, "aweme_list": [] }),
        false,
    )
    .unwrap();
    assert_eq!(terminal["hasMore"], json!(false));
    assert_eq!(terminal["received"], json!(0));
    assert_eq!(
        err_code(parse_favorites_page(
            &json!({ "status_code": 0, "has_more": 1, "cursor": "5" }),
            false
        )),
        "UPSTREAM_CHANGED"
    );
    assert_eq!(
        err_code(parse_response(
            r#"[{"status_code":0}]"#,
            200,
            &ctx("favorites")
        )),
        "UPSTREAM_CHANGED"
    );
}

#[test]
fn risk_and_verification_precede_content_absence() {
    for status_code in [8, 2154, 2156, 10000, 10001] {
        let body = json!({ "status_code": status_code, "aweme_detail": null, "filter_detail": { "aweme_id": "1" } }).to_string();
        assert_eq!(
            err_code(parse_response(
                &body,
                200,
                &ResponseContext {
                    operation: Some(mylike_douyin::Operation::Detail),
                    work_id: Some("1".into()),
                    action: None,
                }
            )),
            "UPSTREAM_RISK_CONTROL"
        );
    }
    for extra in [
        json!({ "status_code": 2053, "captcha": { "url": "https://private.invalid/" } }),
        json!({ "status_code": 2053, "verify_page": "verify" }),
        json!({ "status_code": 2053, "verify_center_decision_conf": { "detail": "verify" } }),
    ] {
        assert_eq!(
            err_code(assert_detail_response(&extra, "1")),
            "VERIFICATION_REQUIRED"
        );
    }
    assert_eq!(
        parse_favorite_state(
            &json!({ "status_code": 0, "aweme_detail": { "aweme_id": "1", "collect_stat": 1, "desc": "captcha 教学" } }),
            "1"
        )
        .unwrap()["collected"],
        json!(true)
    );
    assert_eq!(
        err_code(parse_response(r#"{"status_code":8}"#, 200, &ctx("self"))),
        "API_REJECTED"
    );
    let error = parse_response(r#"{"status_code":4}"#, 200, &ctx("favorites")).unwrap_err();
    assert!(error.message.contains("单次业务拒绝不代表账号已退出"));
    let error = parse_response(
        r#"{"status_code":3002184}"#,
        200,
        &ResponseContext {
            operation: Some(mylike_douyin::Operation::FavoriteFolderCreate),
            work_id: None,
            action: Some("0".into()),
        },
    )
    .unwrap_err();
    assert!(error.message.contains("等待约 30 秒"));
}

#[test]
fn business_2053_only_for_detail_or_uncollect() {
    for operation in ["detail", "favoriteRemove"] {
        let error = parse_response(
            r#"{"status_code":2053}"#,
            200,
            &ResponseContext {
                operation: Some(mylike_douyin::Operation::parse(operation).unwrap()),
                work_id: Some("1".into()),
                action: None,
            },
        )
        .unwrap_err();
        assert_eq!(error.code, "CONTENT_UNAVAILABLE");
    }
    let error = parse_response(
        r#"{"status_code":2053}"#,
        200,
        &ResponseContext {
            operation: Some(mylike_douyin::Operation::FavoriteAdd),
            work_id: Some("1".into()),
            action: None,
        },
    )
    .unwrap_err();
    assert_eq!(error.code, "API_REJECTED");
    assert_eq!(
        err_code(parse_favorite_state(
            &json!({ "status_code": 0, "aweme_detail": { "aweme_id": "1" } }),
            "1"
        )),
        "UPSTREAM_CHANGED"
    );
}

#[test]
fn withheld_reads_uncertain_writes_http_errors_and_collection_schema() {
    for body in ["", "{}"] {
        for operation in [
            "favorites",
            "folders",
            "folderItems",
            "detail",
            "comments",
            "commentReplies",
        ] {
            let error = parse_response(
                body,
                200,
                &ResponseContext {
                    operation: Some(mylike_douyin::Operation::parse(operation).unwrap()),
                    work_id: Some("1".into()),
                    action: None,
                },
            )
            .unwrap_err();
            assert_eq!(error.code, "UPSTREAM_RISK_CONTROL", "{operation} {body:?}");
        }
        let error = parse_response(
            body,
            200,
            &ResponseContext {
                operation: Some(mylike_douyin::Operation::FavoriteRemove),
                work_id: Some("1".into()),
                action: None,
            },
        )
        .unwrap_err();
        assert_eq!(error.code, "EMPTY_RESPONSE");
    }
    assert_eq!(
        err_code(parse_response("{}", 429, &ctx("favorites"))),
        "RATE_LIMITED"
    );
    assert_eq!(
        err_code(parse_response("{}", 403, &ctx("favorites"))),
        "AUTH_REQUIRED"
    );
    assert_eq!(
        err_code(parse_response("{}", 503, &ctx("favorites"))),
        "NETWORK_ERROR"
    );
    assert_eq!(
        err_code(parse_response(
            "<html>verify</html>",
            200,
            &ctx("favorites")
        )),
        "VERIFICATION_REQUIRED"
    );
    for data in [
        json!({ "status_code": 0, "has_more": 1, "cursor": "5" }),
        json!({ "status_code": 0, "has_more": 0, "aweme_list": {} }),
        json!({ "status_code": 0, "has_more": "maybe", "aweme_list": [] }),
        json!({ "status_code": 0, "has_more": 1, "cursor": "bad", "aweme_list": [] }),
        json!({ "status_code": 0, "has_more": 1, "cursor": "0", "aweme_list": [] }),
    ] {
        assert_eq!(
            err_code(parse_favorites_page(&data, true)),
            "UPSTREAM_CHANGED"
        );
    }
    assert_eq!(
        err_code(parse_favorite_folders(
            &json!({ "status_code": 0, "has_more": 0, "collects_list": [{ "collects_id": "bad" }] }),
            false
        )),
        "UPSTREAM_CHANGED"
    );
}
